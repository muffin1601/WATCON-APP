import "server-only";
import { z } from "zod";
import type { DocumentData } from "firebase-admin/firestore";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, nowTs, ref } from "@/lib/firebase/store";
import { addMoney, formatINR } from "@/lib/money";
import { raSettlementFs } from "./ra-settlement.fs";
import { can } from "@/lib/permissions/definitions";
import { parseInput, requirePermission } from "@/modules/commercial/core";
import { dec, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { milestonesSchema, type MilestoneInput } from "@/modules/commercial/payment-terms";
import { decM, decQ, decR, decP, milestoneRow, type D } from "./fs-shared";
import type { Api } from "./milestone-billing.types";
import { summarise } from "./milestone-billing.shared";
import type { SoForBilling } from "./milestone-billing.types";
import { soMilestoneDocs } from "./sales-order.fs";

/**
 * Sales-order payment schedule on Firestore: milestones are embedded in the SO document
 * (`milestones[]`, `milestoneIds[]`). Client money (running bills, receipts) belongs to the
 * billing module, which is not on Firestore yet ("billing" key): received = 0 until then.
 */

const ACTIVE_SO = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"];

async function loadSo(actorOrg: string, id: string, visible: (p: string) => boolean): Promise<D> {
  const s = await ref(actorOrg, COL.salesOrders, id).get();
  if (!s.exists || !visible(s.get("projectId"))) throw new NotFoundError("Sales order");
  return { ...s.data()!, id: s.id };
}

/** Stored SO → the Prisma shape `summarise` expects. */
function forBilling(so: D): SoForBilling {
  return {
    id: so.id,
    status: so.status,
    total: decM(so.total),
    lines: ((so.lines ?? []) as DocumentData[]).map((l) => ({ ...l, itemBrandId: l.itemBrandId ?? null, taxable: decM(l.taxable), quantity: decQ(l.quantity), deliveredQty: decQ(l.deliveredQty), returnedQty: decQ(l.returnedQty), rate: decR(l.rate), gstRate: decP(l.gstRate) })),
    milestones: ((so.milestones ?? []) as DocumentData[]).map((m) => milestoneRow(m, { soId: so.id, organizationId: so.organizationId })),
  } as unknown as SoForBilling;
}

export const getSoBilling: Api["getSoBilling"] = async (actor, soId) => {
  requirePermission(actor, "so.view");
  const so = await loadSo(actor.organizationId, soId, await requiredScopeFilter(actor));
  // Client money for this order: paid on its running bills + advance recovered on them + money still held on receipts made against it.
  const settlement = await raSettlementFs(actor.organizationId, so.projectId);
  const received = addMoney("0.00", ...[...settlement.bills.values()].filter((b) => b.soId === so.id).flatMap((b) => [b.paid, b.recovered]), ...[...settlement.receipts.values()].filter((r) => r.soId === so.id).map((r) => r.free));
  const s = summarise(forBilling(so), received);
  return { ...s, can: { editSchedule: can(actor, "so.manage") && !["CANCELLED", "CLOSED"].includes(so.status), markAchieved: can(actor, "so.manage") && ACTIVE_SO.includes(so.status) } };
};

export const setSoMilestones: Api["setSoMilestones"] = async (actor, soId, input) => {
  requirePermission(actor, "so.manage");
  const data = parseInput(z.object({ milestones: milestonesSchema }), input);
  const orgId = actor.organizationId;
  await loadSo(orgId, soId, await requiredScopeFilter(actor));
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(orgId, COL.salesOrders, soId));
    const so = snap.data()!;
    // Bills match instalments to terms by id: once a running bill claims a term, the schedule is fixed.
    const bills = await tx.get(col(orgId, COL.raBills).where("soId", "==", soId));
    const claiming = bills.docs.filter((b) => b.get("status") !== "CANCELLED" && ((b.get("lines") ?? []) as DocumentData[]).some((l) => l.milestoneId));
    if (claiming.length) throw new ValidationError(`The payment terms are already claimed on running bill ${claiming.map((b) => b.get("number")).join(", ")}, so they cannot change now. Cancel those bills first, or request an amendment for the order value.`);
    const rows = soMilestoneDocs(dec.money(so.total), data.milestones as MilestoneInput[]);
    tx.update(snap.ref, { milestones: rows, milestoneIds: rows.map((r) => r.id), updatedAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so.schedule_updated", entityType: "sales_order", entityId: soId, projectId: so.projectId, summary: `Set payment schedule on ${so.number}: ${rows.map((r) => `${r.label} ${r.basis === "PERCENT" ? `${dec.rate(r.percent)}%` : ""} ${formatINR(dec.money(r.amount))}`).join("; ") || "removed"}` });
  });
};

export const markMilestoneAchieved: Api["markMilestoneAchieved"] = async (actor, milestoneId, note) => {
  requirePermission(actor, "so.manage");
  const orgId = actor.organizationId;
  const found = await col(orgId, COL.salesOrders).where("milestoneIds", "array-contains", milestoneId).limit(1).get();
  const visible = await requiredScopeFilter(actor);
  const first = found.docs[0];
  if (!first || !visible(first.get("projectId"))) throw new NotFoundError("Milestone");
  if (!ACTIVE_SO.includes(first.get("status"))) throw new ValidationError("The sales order must be approved first.");
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(first.ref);
    const so = snap.data()!;
    const ms = (so.milestones ?? []) as DocumentData[];
    const m = ms.find((x) => x.id === milestoneId);
    if (!m) throw new NotFoundError("Milestone");
    if (m.achievedAt) return;
    tx.update(snap.ref, { milestones: ms.map((x) => (x.id === milestoneId ? { ...x, achievedAt: nowTs(), achievedById: actor.id } : x)), updatedAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so.milestone_reached", entityType: "sales_order", entityId: snap.id, projectId: so.projectId, summary: `Milestone “${m.label}” on ${so.number} confirmed as reached${note ? ` – ${note}` : ""} (payment now due; not a payment)` });
  });
};


