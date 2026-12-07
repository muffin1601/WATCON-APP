import "server-only";
import type { Transaction } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { usersById } from "@/lib/firebase/masters";
import { enc } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, col, has, newId, nowTs, ref, toDateReq } from "@/lib/firebase/store";
import { addMoney, cmpMoney, formatINR, pctOf } from "@/lib/money";
import { can, type PermissionKey } from "@/lib/permissions/definitions";
import { parseInput, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import { assertTransition, partiesById, projectRefs, scopeFilter } from "@/modules/commercial/core.fs";
import type { EntityAccess } from "@/modules/documents/access";
import { billOutstanding, billSettlement, day, isBillOpen, iso, m2, p2, withId, type D } from "./fs-shared";
import type { Api } from "./notes.types";
import { noteListQuerySchema, noteSchema } from "./notes.shared";

/**
 * Supplier credit / debit notes on Firestore (`adjustmentNotes`, partyRole SUPPLIER). Approving applies the note to
 * the supplier bill's `adjustedAmount` in the same transaction; cancelling an applied note (Super Admin) reverses it.
 * Client credit-note records (Tally) share the collection but carry partyRole CLIENT and are never listed here.
 */
const perms = () => ({ view: "bills.view", manage: "bills.manage", approve: "bills.approve" }) as { view: PermissionKey; manage: PermissionKey; approve: PermissionKey };

async function loadScoped(actor: Parameters<typeof scopeFilter>[0], id: string): Promise<D> {
  const s = await ref(actor.organizationId, COL.adjustmentNotes, id).get();
  if (!s.exists || s.get("partyRole") !== "SUPPLIER" || !can(actor, "bills.view") || !(await scopeFilter(actor))(s.get("projectId"))) throw new NotFoundError("Note");
  return withId(s);
}

export const createNote: Api["createNote"] = async (actor, input) => {
  const data = parseInput(noteSchema, input);
  requirePermission(actor, perms().manage);
  if (!data.supplierBillId) throw new ValidationError("Choose the supplier bill this note adjusts.", { supplierBillId: "Required." });
  const orgId = actor.organizationId;
  const visible = await scopeFilter(actor);
  const taxAmount = pctOf(data.taxable, data.gstRate);
  const total = addMoney(data.taxable, taxAmount);
  const id = newId();
  const out = await adminDb().runTransaction(async (tx) => {
    const bs = await tx.get(ref(orgId, COL.supplierBills, data.supplierBillId!));
    if (!bs.exists || !visible(bs.get("projectId"))) throw new ValidationError("Supplier bill not found.", { supplierBillId: "Not found." });
    const b = withId(bs);
    if (!isBillOpen(b.status)) throw new ValidationError(`${b.number} is not open (status ${String(b.status).replace(/_/g, " ").toLowerCase()}), so it cannot be adjusted.`);
    const outstanding = billOutstanding(b);
    if (cmpMoney(total, outstanding) > 0) throw new ValidationError(`The note (${formatINR(total)}) is more than the ${formatINR(outstanding)} still outstanding on ${b.number}.`, { taxable: "More than outstanding." });
    const number = await allocateDocNumber(tx, orgId, data.noteType === "CREDIT" ? "CN" : "DN", new Date(`${data.noteDate}T00:00:00.000Z`));
    tx.create(ref(orgId, COL.adjustmentNotes, id), { organizationId: orgId, number, noteType: data.noteType, partyRole: "SUPPLIER", partyId: b.partyId, projectId: b.projectId ?? null, supplierBillId: b.id, clientInvoiceId: null, raBillId: null, financialYear: null, noteDate: data.noteDate, partyNoteRef: data.partyNoteRef ?? null, reason: data.reason, taxMode: b.taxMode, taxable: enc.money(data.taxable), gstRate: enc.pct(data.gstRate), taxAmount: enc.money(taxAmount), total: enc.money(total), status: "DRAFT", version: 1, createdById: actor.id, approvedById: null, approvedAt: null, createdAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "note.created", entityType: "adjustment_note", entityId: id, projectId: b.projectId ?? null, summary: `Drafted ${data.noteType === "CREDIT" ? "credit" : "debit"} note ${number} for ${formatINR(total)} against ${b.number} – ${data.reason}` });
    return { id, number };
  });
  return out as unknown as Awaited<ReturnType<Api["createNote"]>>;
};

export const noteAction: Api["noteAction"] = async (actor, id, action, opts) => {
  const n = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const p = perms();
  const total = m2(n.total);
  const nRef = ref(orgId, COL.adjustmentNotes, id);
  const log = (tx: Transaction, verb: string) => auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `note.${action}`, entityType: "adjustment_note", entityId: id, projectId: n.projectId ?? null, summary: `${verb} note ${n.number} (${formatINR(total)})${opts.note ? ` – ${opts.note}` : ""}` });
  if (action === "approve") {
    requirePermission(actor, p.approve, "You do not have permission to apply a credit / debit note.");
    await adminDb().runTransaction(async (tx) => {
      const cur = await tx.get(nRef);
      assertTransition(cur.data(), ["DRAFT"], opts.version, "note");
      const bs = n.supplierBillId ? await tx.get(ref(orgId, COL.supplierBills, n.supplierBillId)) : null;
      if (bs) {
        const b = withId(bs);
        if (!isBillOpen(b.status)) throw new ValidationError(`Bill ${b.number} is no longer open.`);
        if (cmpMoney(total, billOutstanding(b)) > 0) throw new ValidationError(`The note is more than what is still outstanding on ${b.number}.`);
        tx.update(bs.ref, { ...billSettlement(b, { adjusted: total }), version: FieldValue.increment(1), updatedAt: nowTs() });
      }
      tx.update(nRef, { status: "APPROVED", approvedById: actor.id, approvedAt: nowTs(), version: FieldValue.increment(1) });
      log(tx, "Approved and applied");
    });
    return;
  }
  if (!opts.note?.trim()) throw new ValidationError("Give a reason for cancelling.", { note: "Reason required." });
  if (n.status === "APPROVED") requireSuperAdmin(actor, "cancel an applied credit / debit note");
  else requirePermission(actor, p.manage);
  await adminDb().runTransaction(async (tx) => {
    const cur = await tx.get(nRef);
    assertTransition(cur.data(), ["DRAFT", "APPROVED"], opts.version, "note");
    const bs = n.status === "APPROVED" && n.supplierBillId ? await tx.get(ref(orgId, COL.supplierBills, n.supplierBillId)) : null;
    if (bs?.exists) tx.update(bs.ref, { ...billSettlement(withId(bs), { adjusted: `-${total}` }), version: FieldValue.increment(1), updatedAt: nowTs() });
    tx.update(nRef, { status: "CANCELLED", version: FieldValue.increment(1) });
    log(tx, "Cancelled");
  });
};

export const listNotes: Api["listNotes"] = async (actor, raw) => {
  requirePermission(actor, "bills.view");
  const q = noteListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const [snap, visible, parties, proj] = await Promise.all([col(orgId, COL.adjustmentNotes).where("partyRole", "==", "SUPPLIER").get(), scopeFilter(actor), partiesById(orgId), projectRefs(orgId)]);
  const base = snap.docs.map(withId).filter((d) => visible(d.projectId));
  const rows = base
    .filter((d) => (!q.status || d.status === q.status) && (!q.projectId || d.projectId === q.projectId) && (!q.q || has(d.number, q.q) || has(d.reason, q.q) || has(parties.get(d.partyId)?.name, q.q)))
    .sort((a, b) => String(b.noteDate).localeCompare(String(a.noteDate)) || toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime());
  const page = rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
  const billIds = [...new Set(page.map((r) => r.supplierBillId).filter(Boolean))] as string[];
  const bills = billIds.length ? await adminDb().getAll(...billIds.map((b) => ref(orgId, COL.supplierBills, b))) : [];
  const billNo = new Map(bills.filter((b) => b.exists).map((b) => [b.id, b.get("number") as string]));
  return {
    total: rows.length, page: q.page, pageSize: q.pageSize, query: q, drafts: base.filter((d) => d.status === "DRAFT").length,
    rows: page.map((r) => { const pr = proj(r.projectId); return { id: r.id, number: r.number, noteType: r.noteType, partyRole: r.partyRole, noteDate: iso(r.noteDate)!, reason: r.reason, total: m2(r.total), status: r.status, party: { id: r.partyId, name: parties.get(r.partyId)?.name ?? "—" }, project: pr ? { id: pr.id, code: pr.code } : null, against: r.supplierBillId ? { href: `/supplier-bills/${r.supplierBillId}`, number: billNo.get(r.supplierBillId) ?? "—" } : null }; }),
  } as unknown as Awaited<ReturnType<Api["listNotes"]>>;
};

export const getNote: Api["getNote"] = async (actor, id) => {
  const n = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const [parties, proj, users, bill] = await Promise.all([partiesById(orgId), projectRefs(orgId), usersById(orgId), n.supplierBillId ? ref(orgId, COL.supplierBills, n.supplierBillId).get() : Promise.resolve(null)]);
  const party = parties.get(n.partyId);
  const pr = proj(n.projectId);
  const p = perms();
  const nm = (uid: string | null | undefined) => (uid ? { fullName: users.get(uid)?.fullName ?? "—" } : null);
  return {
    note: { ...n, noteDate: day(n.noteDate)!, approvedAt: n.approvedAt ? toDateReq(n.approvedAt) : null, createdAt: toDateReq(n.createdAt), taxable: m2(n.taxable), gstRate: p2(n.gstRate), taxAmount: m2(n.taxAmount), total: m2(n.total),
      party: party ? { id: party.id, name: party.name, gstin: party.gstin, stateCode: party.stateCode, address: party.address, city: party.city, phone: party.phone } : { id: n.partyId, name: "—", gstin: null, stateCode: null, address: null, city: null, phone: null },
      project: pr ? { id: pr.id, code: pr.code, name: pr.name } : null,
      supplierBill: bill?.exists ? { id: bill.id, number: bill.get("number"), supplierInvoiceNo: bill.get("supplierInvoiceNo") } : null,
      createdBy: nm(n.createdById) ?? { fullName: "—" }, approvedBy: nm(n.approvedById) },
    can: {
      approve: n.status === "DRAFT" && can(actor, p.approve),
      approveBlockedReason: n.status === "DRAFT" && !can(actor, p.approve) ? "You do not have permission to apply this note." : null,
      cancel: n.status !== "CANCELLED" && can(actor, n.status === "APPROVED" ? p.approve : p.manage),
    },
  } as unknown as Awaited<ReturnType<Api["getNote"]>>;
};

export const noteAccess: Api["noteAccess"] = async (actor, id): Promise<EntityAccess | null> => {
  const s = await ref(actor.organizationId, COL.adjustmentNotes, id).get();
  if (!s.exists || s.get("partyRole") !== "SUPPLIER" || !can(actor, "bills.view") || !(await scopeFilter(actor))(s.get("projectId"))) return null;
  return { projectId: s.get("projectId") ?? null, label: s.get("number"), canView: true, canUpload: can(actor, perms().manage), locked: s.get("status") !== "DRAFT" };
};

export const noteTargets: Api["noteTargets"] = async (actor, projectId) => {
  if (!can(actor, "bills.manage")) return { bills: [] };
  const orgId = actor.organizationId;
  const [snap, visible, parties, proj] = await Promise.all([col(orgId, COL.supplierBills).where("status", "in", ["APPROVED", "PARTIALLY_PAID"]).get(), scopeFilter(actor), partiesById(orgId), projectRefs(orgId)]);
  const bills = snap.docs.map(withId).filter((b) => visible(b.projectId) && (!projectId || b.projectId === projectId)).sort((a, b) => String(b.invoiceDate).localeCompare(String(a.invoiceDate))).slice(0, 500);
  return { bills: bills.map((b) => ({ id: b.id, label: `${b.number} · ${parties.get(b.partyId)?.name ?? "—"} · inv ${b.supplierInvoiceNo}`, project: proj(b.projectId)?.code ?? null, outstanding: billOutstanding(b), taxMode: b.taxMode })) } as Awaited<ReturnType<Api["noteTargets"]>>;
};
