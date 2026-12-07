import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { COL } from "@/lib/firebase/paths";
import { col, toDate } from "@/lib/firebase/store";
import { dec } from "@/lib/firebase/numbers";
import { addMoney, cmpMoney, cmpQty, qtyTimesRate, subMoney } from "@/lib/money";
import { can, canAny, type Actor } from "@/lib/permissions/definitions";
import { assertProjectVisibleFs } from "@/modules/commercial/core.fs";
import { getMrp } from "@/modules/planning/service";
import { clientAccount } from "@/modules/sales/client-account";
import { soBillingPositionFs } from "@/modules/sales/so-running-bill.fs";
import { evaluateProof } from "@/modules/stores/proof-rules";
import type { ActionCard } from "./action-required";

/** Firestore "Action required" cards — same cards and wording as the PostgreSQL version. */
export async function projectActionRequiredFs(actor: Actor, projectId: string): Promise<ActionCard[]> {
  await assertProjectVisibleFs(actor, projectId);
  const org = actor.organizationId;
  const t = (tab: string, extra = "") => `/projects/${projectId}?tab=${tab}${extra}`;
  const cards: ActionCard[] = [];
  type D = DocumentData & { id: string };
  const list = async (name: typeof COL[keyof typeof COL], statuses: string[]): Promise<D[]> => (await col(org, name).where("projectId", "==", projectId).where("status", "in", statuses).get()).docs.map((d) => ({ ...d.data(), id: d.id }));

  const [plan, pendingPos, drafts, account, bills, sos] = await Promise.all([
    can(actor, "mrp.view") ? getMrp(actor, { projectId, view: "open" }) : Promise.resolve(null),
    can(actor, "po.view") ? list(COL.purchaseOrders, ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"]) : Promise.resolve(null),
    can(actor, "grn.view") ? list(COL.grns, ["DRAFT", "REJECTED"]) : Promise.resolve(null),
    canAny(actor, "rabill.view", "payments.view") ? clientAccount(actor, { projectId }).catch(() => null) : Promise.resolve(null),
    can(actor, "bills.view") ? list(COL.supplierBills, ["APPROVED", "PARTIALLY_PAID"]) : Promise.resolve(null),
    can(actor, "rabill.view") ? list(COL.salesOrders, ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"]) : Promise.resolve(null),
  ]);

  if (plan) {
    const toOrder = plan.rows.filter((r) => cmpQty(r.toOrder, "0") > 0);
    const value = addMoney("0", ...toOrder.map((r) => r.estimatedCost ?? "0"));
    cards.push({ key: "order", label: "Materials needing ordering", count: toOrder.length, amount: toOrder.length ? value : null, detail: toOrder.length ? "Not covered by stock or open orders — request rates or raise a PO" : "Everything planned is covered", href: t("planning", "&status=TO_ORDER"), tone: toOrder.length ? "action" : "done" });
    if (can(actor, "stock.transfer")) {
      const ready = plan.rows.filter((r) => Number(r.requiredQty) - Number(r.issuedQty) > 0 && Number(r.freeStock) + Number(r.projectReserved) > 0);
      cards.push({ key: "issue", label: "Materials ready to issue", count: ready.length, detail: ready.length ? "In the warehouse and still needed at site" : "Nothing in stock waiting to go to site", href: `/projects/${projectId}/issue`, tone: ready.length ? "action" : "done" });
    }
  }
  if (pendingPos) {
    const open = pendingPos.filter((p) => ((p.lines ?? []) as DocumentData[]).some((l) => (l.quantity ?? 0) > (l.acceptedQty ?? 0)));
    cards.push({ key: "delivery", label: "POs awaiting delivery", count: open.length, detail: open.length ? "Approved orders with material still to arrive" : "No deliveries pending", href: `/purchase-orders?projectId=${projectId}&pending=1`, tone: open.length ? "warn" : "done" });
  }
  if (drafts) {
    const files = new Map<string, { id: string; category: string; mimeType: string; fileName: string }[]>();
    for (let i = 0; i < drafts.length; i += 30) {
      const snap = await col(org, COL.attachments).where("entityType", "==", "grn").where("entityId", "in", drafts.slice(i, i + 30).map((d) => d.id)).get();
      for (const a of snap.docs) if (!a.get("deleted")) files.set(a.get("entityId"), [...(files.get(a.get("entityId")) ?? []), { id: a.id, category: a.get("category"), mimeType: a.get("mimeType"), fileName: a.get("fileName") }]);
    }
    const missing = drafts.filter((d) => !evaluateProof({ poId: d.poId ?? null, challanId: d.challanId ?? null, lines: ((d.lines ?? []) as DocumentData[]).map((l) => ({ damagedQty: dec.qty(l.damagedQty ?? 0), rejectedQty: dec.qty(l.rejectedQty ?? 0) })) }, files.get(d.id) ?? []).complete);
    cards.push({ key: "proof", label: "Receipts awaiting proof", count: missing.length, detail: missing.length ? "Photos or signed challan still to upload before submitting" : "No receipts waiting for proof", href: `/site-receipts?projectId=${projectId}&status=DRAFT`, tone: missing.length ? "bad" : "done" });
  }
  if (sos) {
    let lines = 0;
    let value = "0.00";
    let only: string | null = null;
    const positions = await Promise.all(sos.map((so) => soBillingPositionFs(null, org, so.id)));
    for (const [i, so] of sos.entries()) {
      const pos = positions[i]!.lines.filter((l) => l.kind === "MATERIAL" && cmpQty(l.billable, "0") > 0);
      if (!pos.length) continue;
      lines += pos.length;
      only = only === null ? so.id : "many";
      value = addMoney(value, ...pos.map((l) => qtyTimesRate(l.billable, l.rate)));
    }
    cards.push({ key: "billing", label: "Deliveries ready for billing", count: lines, amount: lines ? value : null, detail: lines ? "Material received at site / delivered and not yet on a running bill" : "All delivered material is billed", href: only && only !== "many" ? `/running-bills/new?soId=${only}` : t("running-bills"), tone: lines ? "action" : "done" });
  }
  if (account) {
    const due = cmpMoney(account.outstandingBilled, "0") > 0;
    cards.push({ key: "client", label: "Client outstanding", count: due ? 1 : 0, amount: account.outstandingBilled, detail: due ? "Certified running bills not yet paid" : "Nothing outstanding", href: t("running-bills"), tone: due ? "warn" : "done" });
  }
  if (bills) {
    const today = new Date();
    const m = (v: unknown) => dec.money(v ?? 0);
    const open = bills.map((b) => ({ due: toDate(b.dueDate), left: subMoney(subMoney(m(b.netPayable), m(b.paidAmount)), m(b.adjustedAmount)) })).filter((b) => cmpMoney(b.left, "0") > 0);
    const overdue = open.filter((b) => b.due && b.due < today);
    cards.push({ key: "supplier", label: "Supplier payments due", count: open.length, amount: open.length ? addMoney("0", ...open.map((b) => b.left)) : null, detail: overdue.length ? `${overdue.length} past due date` : open.length ? "Approved bills not yet paid" : "No supplier bills due", href: `/supplier-bills?projectId=${projectId}&view=unpaid`, tone: overdue.length ? "bad" : open.length ? "warn" : "done" });
  }
  return cards;
}
