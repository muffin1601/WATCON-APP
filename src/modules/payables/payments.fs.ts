import "server-only";
import { z } from "zod";
import type { DocumentData } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { lockAttachmentsInTx } from "@/lib/firebase/attachments";
import { usersById } from "@/lib/firebase/masters";
import { enc } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, col, deterministicUuid, has, newId, nowTs, ref, toDateReq } from "@/lib/firebase/store";
import { addMoney, cmpMoney, formatINR, subMoney } from "@/lib/money";
import { can } from "@/lib/permissions/definitions";
import { isSuperAdmin, parseInput, requireSuperAdmin, requirePermission } from "@/modules/commercial/core";
import { assertProjectUsableFs, partiesById, projectRefs, requiredScopeFilter, scopeFilter } from "@/modules/commercial/core.fs";
import { moneyField } from "@/modules/commercial/pricing";
import type { EntityAccess } from "@/modules/documents/access";
import { storeEvidenceFs } from "@/modules/documents/attachments.fs";
import { computeRaSettlement, prepareRaPaymentRefresh, raSettlementFs, readSettlementDocs, applyPatch } from "@/modules/sales/ra-settlement.fs";
import { uuid } from "@/lib/validations/common";
import { assertCanApproveFs, billOutstanding, billSettlement, day, iso, isBillOpen, m2, unallocatedOf, withId, type D } from "./fs-shared";
import type { Api } from "./payments.types";
import { paymentListQuerySchema, paymentSchema, refundSchema } from "./payments.shared";

/**
 * Supplier payments (OUT) and client receipts (IN) on Firestore (`payments`, `paymentAllocations`).
 * - One transaction posts payment + allocations + bill paid totals + audit. The payment id is DERIVED from the
 *   form's idempotency key and written with create(), so a repeated / racing submit can only produce one payment.
 * - Allocations are reversed, never deleted; cancelling a payment reverses all of them.
 * - Client receipts are never allocated to documents: they settle running bills automatically (ra-settlement.fs),
 *   and what no bill needs yet is the client's advance. Applying an advance is therefore never new money.
 */

const AUTO_RA = "Client payments are applied to running bills automatically, oldest first — they are not set against invoices. Whatever is not needed yet stays as the client's advance.";
const allocationSchema = z.object({ documentId: uuid, amount: moneyField.refine((v) => Number(v) > 0, "Must be greater than zero.") });
const OPEN_SO = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"];
const dateOf = (s: string) => new Date(`${s}T00:00:00.000Z`);
type PaymentRow = Awaited<ReturnType<Api["createPayment"]>>;

/** Stored payment → the Prisma-like row services return. */
function paymentRow(p: D): PaymentRow {
  return {
    ...p,
    paymentDate: dateOf(p.paymentDate),
    amount: m2(p.amount),
    tdsAmount: m2(p.tdsAmount),
    allocatedAmount: m2(p.allocatedAmount),
    refundedAmount: m2(p.refundedAmount),
    cancelledAt: p.cancelledAt ? toDateReq(p.cancelledAt) : null,
    createdAt: toDateReq(p.createdAt),
  } as unknown as PaymentRow;
}

async function loadScoped(actor: { organizationId: string } & Parameters<typeof scopeFilter>[0], id: string): Promise<D> {
  const s = await ref(actor.organizationId, COL.payments, id).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) throw new NotFoundError("Payment");
  return withId(s);
}

// ─────────────────────────── Create ───────────────────────────

export const createPayment: Api["createPayment"] = async (actor, input, proof) => {
  requirePermission(actor, "payments.manage");
  const data = parseInput(paymentSchema, input);
  const orgId = actor.organizationId;
  const paymentId = deterministicUuid("payment", orgId, data.idempotencyKey);
  const first = await ref(orgId, COL.payments, paymentId).get();
  if (first.exists) return paymentRow(withId(first));
  if (data.direction === "OUT" && cmpMoney(data.tdsAmount, "0") > 0) throw new ValidationError("TDS on supplier payments is deducted on the bill, not here.", { tdsAmount: "Not used for supplier payments." });
  const gross = addMoney(data.amount, data.tdsAmount);
  if (cmpMoney(gross, "0") <= 0) throw new ValidationError("Enter the amount.", { amount: "Must be greater than zero." });
  const allocated = addMoney("0.00", ...data.allocations.map((a) => a.amount));
  if (cmpMoney(allocated, gross) > 0) throw new ValidationError(`You have allocated ${formatINR(allocated)}, more than the ${formatINR(gross)} ${data.direction === "OUT" ? "paid" : "received"}.`, { allocations: "Allocated more than the amount." });
  if (data.direction === "IN" && data.allocations.length) throw new ValidationError(AUTO_RA, { allocations: "Applied automatically." });
  if (new Set(data.allocations.map((a) => a.documentId)).size !== data.allocations.length) throw new ValidationError("Each document can appear only once.", { allocations: "Duplicate document." });
  const party = (await partiesById(orgId)).get(data.partyId);
  if (!party || (data.direction === "OUT" ? !party.isSupplier : !party.isClient)) throw new ValidationError(data.direction === "OUT" ? "Choose a supplier." : "Choose a client.", { partyId: "Wrong party type." });
  let projectId = data.projectId;
  const visible = await scopeFilter(actor);
  if (data.poId) {
    if (data.direction !== "OUT") throw new ValidationError("Only supplier payments are made against a purchase order.", { poId: "Supplier payments only." });
    const po = await ref(orgId, COL.purchaseOrders, data.poId).get();
    if (!po.exists || !visible(po.get("projectId"))) throw new ValidationError("Purchase order not found.", { poId: "Not found." });
    if (po.get("partyId") !== party.id) throw new ValidationError(`${po.get("number")} is with a different supplier.`, { poId: "Different supplier." });
    if (["DRAFT", "PENDING_APPROVAL", "REJECTED", "CANCELLED"].includes(po.get("status"))) throw new ValidationError(`${po.get("number")} is not approved, so nothing can be paid against it yet.`, { poId: "PO not approved." });
    if (projectId && projectId !== (po.get("projectId") ?? null)) throw new ValidationError(`${po.get("number")} belongs to ${po.get("projectId") ? "another project" : "general stock"}.`, { projectId: "Different from the PO." });
    projectId = po.get("projectId") ?? null;
  }
  if (data.soId) {
    if (data.direction !== "IN") throw new ValidationError("Only client receipts are recorded against a sales order.", { soId: "Client receipts only." });
    const so = await ref(orgId, COL.salesOrders, data.soId).get();
    if (!so.exists || !(await requiredScopeFilter(actor))(so.get("projectId"))) throw new ValidationError("Sales order not found.", { soId: "Not found." });
    if (so.get("partyId") !== party.id) throw new ValidationError(`${so.get("number")} is with a different client.`, { soId: "Different client." });
    if (!OPEN_SO.includes(so.get("status"))) throw new ValidationError(`${so.get("number")} is not confirmed, so nothing can be received against it yet.`, { soId: "Order not confirmed." });
    if (projectId && projectId !== so.get("projectId")) throw new ValidationError(`${so.get("number")} belongs to another project.`, { projectId: "Different from the sales order." });
    projectId = so.get("projectId");
  }
  if (data.direction === "IN" && !projectId) throw new ValidationError("Select the project this receipt is for.", { projectId: "Select the project this is for." });
  if (data.direction === "OUT" && !projectId && !data.poId) throw new ValidationError("Select the project, or pay against a general-stock purchase order.", { projectId: "Select the project this is for." });
  if (projectId) await assertProjectUsableFs(actor, projectId);

  // Optional proof: stored first (idempotent), locked inside the business transaction.
  const evidence = proof ? await storeEvidenceFs(actor, { entityType: "payment", entityId: paymentId, projectId, label: `payment ${data.reference ?? paymentId.slice(0, 8)}`, category: "PAYMENT_PROOF", description: data.reference ? `Ref ${data.reference}` : null, fileName: proof.fileName, bytes: proof.bytes, idempotencyKey: `payment_${data.idempotencyKey}` }) : null;

  const result = await adminDb().runTransaction(async (tx) => {
    const pRef = ref(orgId, COL.payments, paymentId);
    const again = await tx.get(pRef);
    if (again.exists) return { dup: withId(again) };
    // READ phase: bills to settle (locked), then the client settlement, then the number (last read).
    const bills = new Map<string, D>();
    for (const a of data.allocations) {
      const s = await tx.get(ref(orgId, COL.supplierBills, a.documentId));
      if (!s.exists || !visible(s.get("projectId"))) throw new ValidationError("Supplier bill not found.");
      bills.set(a.documentId, withId(s));
    }
    const date = dateOf(data.paymentDate);
    const doc: DocumentData = {
      organizationId: orgId, number: "", direction: data.direction, partyId: party.id, projectId: projectId ?? null, poId: data.poId, soId: data.soId, isAdvance: data.direction === "IN" && data.isAdvance, paymentDate: data.paymentDate, mode: data.mode, reference: data.reference ?? null, bankAccount: data.bankAccount ?? null,
      amount: enc.money(data.amount), tdsAmount: enc.money(data.tdsAmount), allocatedAmount: enc.money(allocated), refundedAmount: 0, refundOfId: null, status: "POSTED", remarks: data.remarks ?? null, idempotencyKey: data.idempotencyKey, version: 1, createdById: actor.id, cancelledById: null, cancelledAt: null, cancelReason: null, createdAt: nowTs(),
    };
    const labels: string[] = [];
    const billWrites: { id: string; patch: ReturnType<typeof billSettlement> }[] = [];
    for (const a of data.allocations) {
      const b = bills.get(a.documentId)!;
      if (b.partyId !== party.id) throw new ValidationError(`Bill ${b.number} belongs to a different supplier.`);
      if ((b.projectId ?? null) !== (projectId ?? null)) throw new ValidationError(`Bill ${b.number} belongs to a different project. A payment can only settle bills of its own project.`);
      if (data.poId && b.poId && data.poId !== b.poId) throw new ValidationError(`This payment was made against another purchase order; bill ${b.number} is for a different PO.`);
      if (!isBillOpen(b.status)) throw new ValidationError(`Bill ${b.number} is not approved for payment (or is already paid).`);
      const due = billOutstanding(b);
      if (cmpMoney(a.amount, due) > 0) throw new ValidationError(`Bill ${b.number} has only ${formatINR(due)} outstanding.`, { amount: `Maximum ${formatINR(due)}.` });
      billWrites.push({ id: b.id, patch: billSettlement(b, { paid: a.amount }) });
      labels.push(b.number);
    }
    const refresh = data.direction === "IN" ? await prepareRaPaymentRefresh(tx, orgId, projectId, actor.id, { receipts: new Map([[paymentId, { ...doc, id: paymentId, number: "(new)" }]]) }) : () => undefined;
    const number = await allocateDocNumber(tx, orgId, data.direction === "OUT" ? "PAY" : "RCPT", date);
    // WRITE phase.
    tx.create(pRef, { ...doc, number });
    data.allocations.forEach((a, i) => {
      tx.create(col(orgId, COL.paymentAllocations).doc(newId()), { organizationId: orgId, paymentId, supplierBillId: a.documentId, clientInvoiceId: null, amount: enc.money(a.amount), allocatedById: actor.id, allocatedAt: nowTs(), reversedAt: null, reversedById: null, reverseReason: null, partyId: party.id, projectId: projectId ?? null, poId: bills.get(a.documentId)!.poId ?? data.poId, direction: data.direction, _label: labels[i] });
    });
    for (const w of billWrites) tx.update(ref(orgId, COL.supplierBills, w.id), { ...w.patch, version: FieldValue.increment(1), updatedAt: nowTs() });
    refresh();
    if (evidence) lockAttachmentsInTx(tx, orgId, [evidence.id]);
    const advance = subMoney(gross, allocated);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: data.direction === "OUT" ? "payment.made" : "payment.received", entityType: "payment", entityId: paymentId, projectId: projectId ?? null, summary: `${data.direction === "OUT" ? "Paid" : "Received"} ${formatINR(gross)} ${data.direction === "OUT" ? "to" : "from"} ${party.name} (${number})${labels.length ? ` against ${labels.join(", ")}` : ""}${cmpMoney(advance, "0") > 0 ? ` · advance ${formatINR(advance)}` : ""}` });
    return { dup: null, doc: { ...doc, number, id: paymentId } as D };
  });
  return paymentRow(result.dup ?? result.doc!);
};

// ─────────────────────────── Allocate / reverse / cancel ───────────────────────────

export const allocatePayment: Api["allocatePayment"] = async (actor, paymentId, input) => {
  requirePermission(actor, "payments.manage");
  const data = parseInput(allocationSchema, input);
  const orgId = actor.organizationId;
  const p0 = await loadScoped(actor, paymentId);
  const visible = await scopeFilter(actor);
  await adminDb().runTransaction(async (tx) => {
    const ps = await tx.get(ref(orgId, COL.payments, paymentId));
    const bs = await tx.get(ref(orgId, COL.supplierBills, data.documentId));
    const p = withId(ps);
    if (p.status !== "POSTED") throw new ValidationError("This payment is cancelled.");
    if (p.refundOfId) throw new ValidationError("A refund cannot be allocated to documents.");
    if (p.direction === "IN") throw new ValidationError(AUTO_RA);
    const free = unallocatedOf(p);
    if (cmpMoney(data.amount, free) > 0) throw new ValidationError(`Only ${formatINR(free)} of this payment is unallocated.`, { amount: `Maximum ${formatINR(free)}.` });
    if (!bs.exists || !visible(bs.get("projectId"))) throw new ValidationError("Supplier bill not found.");
    const b = withId(bs);
    if (b.partyId !== p.partyId) throw new ValidationError(`Bill ${b.number} belongs to a different supplier.`);
    if ((b.projectId ?? null) !== (p.projectId ?? null)) throw new ValidationError(`Bill ${b.number} belongs to a different project. A payment can only settle bills of its own project.`);
    if (p.poId && b.poId && p.poId !== b.poId) throw new ValidationError(`This payment was made against another purchase order; bill ${b.number} is for a different PO.`);
    if (!isBillOpen(b.status)) throw new ValidationError(`Bill ${b.number} is not approved for payment (or is already paid).`);
    const due = billOutstanding(b);
    if (cmpMoney(data.amount, due) > 0) throw new ValidationError(`Bill ${b.number} has only ${formatINR(due)} outstanding.`, { amount: `Maximum ${formatINR(due)}.` });
    tx.create(col(orgId, COL.paymentAllocations).doc(newId()), { organizationId: orgId, paymentId, supplierBillId: b.id, clientInvoiceId: null, amount: enc.money(data.amount), allocatedById: actor.id, allocatedAt: nowTs(), reversedAt: null, reversedById: null, reverseReason: null, partyId: p.partyId, projectId: p.projectId ?? null, poId: b.poId ?? p.poId ?? null, direction: "OUT" });
    tx.update(ref(orgId, COL.supplierBills, b.id), { ...billSettlement(b, { paid: data.amount }), version: FieldValue.increment(1), updatedAt: nowTs() });
    tx.update(ps.ref, { allocatedAmount: enc.money(addMoney(m2(p.allocatedAmount), data.amount)), version: FieldValue.increment(1) });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "payment.allocated", entityType: "payment", entityId: paymentId, projectId: p0.projectId ?? null, summary: `Allocated ${formatINR(data.amount)} of ${p0.number} to ${b.number}` });
  });
};

export const reverseAllocation: Api["reverseAllocation"] = async (actor, allocationId, reason) => {
  requireSuperAdmin(actor, "reverse a payment allocation");
  if (!reason?.trim()) throw new ValidationError("Give a reason for reversing.", { note: "Reason required." });
  const orgId = actor.organizationId;
  const a0 = await ref(orgId, COL.paymentAllocations, allocationId).get();
  if (!a0.exists) throw new NotFoundError("Allocation");
  const p0 = await loadScoped(actor, a0.get("paymentId"));
  await adminDb().runTransaction(async (tx) => {
    const as = await tx.get(ref(orgId, COL.paymentAllocations, allocationId));
    const ps = await tx.get(ref(orgId, COL.payments, a0.get("paymentId")));
    const bs = as.get("supplierBillId") ? await tx.get(ref(orgId, COL.supplierBills, as.get("supplierBillId"))) : null;
    if (as.get("reversedAt")) throw new ConflictError("This allocation was already reversed.");
    const amt = m2(as.get("amount"));
    tx.update(as.ref, { reversedAt: nowTs(), reversedById: actor.id, reverseReason: reason.trim() });
    if (bs?.exists) tx.update(bs.ref, { ...billSettlement(withId(bs), { paid: `-${amt}` }), version: FieldValue.increment(1), updatedAt: nowTs() });
    tx.update(ps.ref, { allocatedAmount: enc.money(subMoney(m2(ps.get("allocatedAmount")), amt)), version: FieldValue.increment(1) });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "payment.allocation_reversed", entityType: "payment", entityId: p0.id, projectId: p0.projectId ?? null, summary: `Reversed allocation of ${formatINR(amt)} on ${p0.number} – ${reason.trim()}` });
  });
};

export const cancelPayment: Api["cancelPayment"] = async (actor, id, version, reason) => {
  requireSuperAdmin(actor, "cancel a recorded payment");
  if (!reason?.trim()) throw new ValidationError("Give a reason for cancelling.", { note: "Reason required." });
  const orgId = actor.organizationId;
  const p0 = await loadScoped(actor, id);
  await adminDb().runTransaction(async (tx) => {
    const ps = await tx.get(ref(orgId, COL.payments, id));
    const p = withId(ps);
    if (p.status !== "POSTED" || p.version !== version) throw new ConflictError("This payment was changed by someone else or is already cancelled. Reload and try again.");
    const refunds = await tx.get(col(orgId, COL.payments).where("refundOfId", "==", id).where("status", "==", "POSTED").limit(1));
    if (!refunds.empty) throw new ValidationError("Part of this receipt was refunded. Cancel the refund first.");
    const orig = p.refundOfId ? await tx.get(ref(orgId, COL.payments, p.refundOfId)) : null;
    const allocSnap = await tx.get(col(orgId, COL.paymentAllocations).where("paymentId", "==", id));
    const active = allocSnap.docs.filter((d) => !d.get("reversedAt"));
    const billSnaps = new Map<string, FirebaseFirestore.DocumentSnapshot>();
    for (const a of active) if (a.get("supplierBillId") && !billSnaps.has(a.get("supplierBillId"))) billSnaps.set(a.get("supplierBillId"), await tx.get(ref(orgId, COL.supplierBills, a.get("supplierBillId"))));
    const origPatched = orig?.exists ? { ...withId(orig), refundedAmount: enc.money(subMoney(m2(orig.get("refundedAmount")), m2(p.amount))) } : null;
    const touchesClientMoney = p.direction === "IN" || !!p.refundOfId;
    const refresh = touchesClientMoney
      ? await prepareRaPaymentRefresh(tx, orgId, p.projectId, actor.id, { receipts: new Map<string, D | null>([[id, { ...p, status: "CANCELLED" }], ...(origPatched ? ([[origPatched.id, origPatched]] as [string, D][]) : [])]) })
      : () => undefined;
    // WRITE phase.
    if (origPatched) tx.update(orig!.ref, { refundedAmount: origPatched.refundedAmount, version: FieldValue.increment(1) });
    const running = new Map<string, D>();
    for (const a of active) {
      const bid = a.get("supplierBillId") as string | null;
      const amt = m2(a.get("amount"));
      tx.update(a.ref, { reversedAt: nowTs(), reversedById: actor.id, reverseReason: `Payment cancelled: ${reason.trim()}` });
      if (bid && billSnaps.get(bid)?.exists) {
        const cur = running.get(bid) ?? withId(billSnaps.get(bid)!);
        const patch = billSettlement(cur, { paid: `-${amt}` });
        running.set(bid, { ...cur, ...patch });
        tx.update(billSnaps.get(bid)!.ref, { ...patch, version: FieldValue.increment(1), updatedAt: nowTs() });
      }
    }
    tx.update(ps.ref, { status: "CANCELLED", cancelledById: actor.id, cancelledAt: nowTs(), cancelReason: reason.trim(), allocatedAmount: enc.money(subMoney(m2(p.allocatedAmount), addMoney("0.00", ...active.map((a) => m2(a.get("amount")))))), version: FieldValue.increment(1) });
    refresh();
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "payment.cancelled", entityType: "payment", entityId: id, projectId: p0.projectId ?? null, summary: `Cancelled ${p0.number} (${formatINR(addMoney(m2(p0.amount), m2(p0.tdsAmount)))})${active.length ? `, reversed ${active.length} allocation(s)` : ""} – ${reason.trim()}` });
  });
};

// ─────────────────────────── Refund of a client advance ───────────────────────────

export const refundClientAdvance: Api["refundClientAdvance"] = async (actor, receiptId, input) => {
  requirePermission(actor, "payments.manage");
  const data = parseInput(refundSchema, input);
  const orgId = actor.organizationId;
  const refundId = deterministicUuid("payment", orgId, data.idempotencyKey);
  const first = await ref(orgId, COL.payments, refundId).get();
  if (first.exists) return paymentRow(withId(first));
  const r = await loadScoped(actor, receiptId);
  if (r.direction !== "IN" || r.refundOfId) throw new ValidationError("Only a client receipt's advance can be refunded.");
  requirePermission(actor, "payments.manage", "You do not have permission to approve client refund.");
  await assertCanApproveFs(actor, { docType: "REFUND", amount: data.amount, createdById: r.createdById, what: "client refund" });
  const doc = await adminDb().runTransaction(async (tx) => {
    const rs = await tx.get(ref(orgId, COL.payments, receiptId));
    const again = await tx.get(ref(orgId, COL.payments, refundId));
    if (again.exists) return withId(again);
    const p = withId(rs);
    if (p.status !== "POSTED") throw new ValidationError("This receipt is cancelled.");
    const docs = await readSettlementDocs(tx, orgId, p.projectId);
    const free = computeRaSettlement(applyPatch(docs, { receipts: new Map([[p.id, p]]) })).receipts.get(p.id)?.free ?? "0.00";
    if (cmpMoney(data.amount, free) > 0) throw new ValidationError(`Only ${formatINR(free)} of this receipt is unallocated advance.`, { amount: `Maximum ${formatINR(free)}.` });
    const patched: D = { ...p, refundedAmount: enc.money(addMoney(m2(p.refundedAmount), data.amount)) };
    const refresh = await prepareRaPaymentRefresh(tx, orgId, p.projectId, actor.id, { receipts: new Map([[p.id, patched]]) });
    const number = await allocateDocNumber(tx, orgId, "RFND", dateOf(data.paymentDate));
    const refund: DocumentData = { organizationId: orgId, number, direction: "OUT", partyId: p.partyId, projectId: p.projectId ?? null, poId: null, soId: null, paymentDate: data.paymentDate, mode: data.mode, reference: data.reference ?? null, bankAccount: null, amount: enc.money(data.amount), tdsAmount: 0, allocatedAmount: 0, refundedAmount: 0, refundOfId: p.id, status: "POSTED", remarks: data.reason, idempotencyKey: data.idempotencyKey, version: 1, createdById: actor.id, cancelledById: null, cancelledAt: null, cancelReason: null, createdAt: nowTs() };
    tx.create(ref(orgId, COL.payments, refundId), refund);
    tx.update(rs.ref, { refundedAmount: patched.refundedAmount, version: FieldValue.increment(1) });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "payment.refunded", entityType: "payment", entityId: p.id, projectId: p.projectId ?? null, summary: `Refunded ${formatINR(data.amount)} of advance on ${p.number} (${number}) – ${data.reason}` });
    refresh();
    return { ...refund, id: refundId } as D;
  });
  return paymentRow(doc);
};

// ─────────────────────────── Queries ───────────────────────────

/** receipt id → { applied to running bills, advance still free } for every receipt of these projects. */
async function receiptSettlements(orgId: string, projectIds: (string | null)[]) {
  const out = new Map<string, { applied: string; free: string }>();
  for (const pid of new Set(projectIds.filter((x): x is string => !!x))) {
    const s = await raSettlementFs(orgId, pid);
    for (const [id, r] of s.receipts) out.set(id, { applied: r.applied, free: r.free });
  }
  return out;
}

export const listPayments: Api["listPayments"] = async (actor, raw) => {
  requirePermission(actor, "payments.view");
  const q = paymentListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  let query: FirebaseFirestore.Query = col(orgId, COL.payments).where("direction", "==", q.direction);
  if (q.projectId) query = query.where("projectId", "==", q.projectId);
  if (q.partyId) query = query.where("partyId", "==", q.partyId);
  const [snap, visible, parties, proj] = await Promise.all([query.get(), scopeFilter(actor), partiesById(orgId), projectRefs(orgId)]);
  const base = snap.docs.map(withId).filter((d) => visible(d.projectId));
  const rows = base
    .filter((d) => (!q.status || d.status === q.status) && (!q.q || has(d.number, q.q) || has(d.reference, q.q) || has(parties.get(d.partyId)?.name, q.q)))
    .sort((a, b) => String(b.paymentDate).localeCompare(String(a.paymentDate)) || toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime())
    .slice(0, 2000);
  const settled = q.direction === "IN" ? await receiptSettlements(orgId, rows.map((r) => r.projectId)) : new Map<string, { applied: string; free: string }>();
  const mapped = rows.map((r) => {
    const st = settled.get(r.id);
    const posted = r.status === "POSTED" && !r.refundOfId;
    const pr = proj(r.projectId);
    return {
      id: r.id, number: r.number, direction: r.direction, paymentDate: iso(r.paymentDate)!, mode: r.mode, reference: r.reference ?? null,
      amount: m2(r.amount), tdsAmount: m2(r.tdsAmount), gross: addMoney(m2(r.amount), m2(r.tdsAmount)),
      allocated: q.direction === "IN" ? (posted ? (st?.applied ?? "0.00") : "0.00") : m2(r.allocatedAmount),
      unallocated: posted ? (q.direction === "IN" ? (st?.free ?? "0.00") : unallocatedOf(r)) : "0.00",
      isRefund: !!r.refundOfId, status: r.status, party: { id: r.partyId, name: parties.get(r.partyId)?.name ?? "—" }, project: pr ? { id: pr.id, code: pr.code } : null,
    };
  });
  const filtered = q.advances ? mapped.filter((r) => cmpMoney(r.unallocated, "0") > 0) : mapped;
  const live = base.filter((d) => d.status === "POSTED" && !d.refundOfId);
  const advance = q.direction === "IN" ? addMoney("0.00", ...mapped.map((r) => r.unallocated)) : addMoney("0.00", ...live.map(unallocatedOf));
  return {
    total: filtered.length,
    page: q.page,
    pageSize: q.pageSize,
    query: q,
    rows: filtered.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
    summary: { count: live.length, gross: addMoney("0.00", ...live.map((d) => addMoney(m2(d.amount), m2(d.tdsAmount)))), advance, advanceCount: mapped.filter((r) => cmpMoney(r.unallocated, "0") > 0).length },
  } as unknown as Awaited<ReturnType<Api["listPayments"]>>;
};

export const getPayment: Api["getPayment"] = async (actor, id) => {
  requirePermission(actor, "payments.view");
  const orgId = actor.organizationId;
  const p = await loadScoped(actor, id);
  const [parties, proj, users, refundSnap, allocSnap, orig, po] = await Promise.all([
    partiesById(orgId),
    projectRefs(orgId),
    usersById(orgId),
    col(orgId, COL.payments).where("refundOfId", "==", id).get(),
    col(orgId, COL.paymentAllocations).where("paymentId", "==", id).get(),
    p.refundOfId ? ref(orgId, COL.payments, p.refundOfId).get() : Promise.resolve(null),
    p.poId ? ref(orgId, COL.purchaseOrders, p.poId).get() : Promise.resolve(null),
  ]);
  const billIds = [...new Set(allocSnap.docs.map((a) => a.get("supplierBillId")).filter(Boolean))] as string[];
  const bills = billIds.length ? await adminDb().getAll(...billIds.map((b) => ref(orgId, COL.supplierBills, b))) : [];
  const billById = new Map(bills.filter((b) => b.exists).map((b) => [b.id, b]));
  const party = parties.get(p.partyId);
  const isReceipt = p.direction === "IN" && !p.refundOfId;
  const st = isReceipt && p.projectId && p.status === "POSTED" ? await raSettlementFs(orgId, p.projectId) : null;
  const unallocated = p.status === "POSTED" && !p.refundOfId ? (isReceipt ? (st?.receipts.get(p.id)?.free ?? "0.00") : unallocatedOf(p)) : "0.00";
  const raApplications = st?.applications.get(p.id) ?? [];
  const userName = (uid: string | null | undefined) => (uid ? { fullName: users.get(uid)?.fullName ?? "—" } : null);
  const allocations = allocSnap.docs
    .map((a) => ({ id: a.id, organizationId: orgId, paymentId: id, supplierBillId: a.get("supplierBillId") ?? null, clientInvoiceId: a.get("clientInvoiceId") ?? null, amount: m2(a.get("amount")), allocatedById: a.get("allocatedById"), allocatedAt: toDateReq(a.get("allocatedAt")), reversedAt: a.get("reversedAt") ? toDateReq(a.get("reversedAt")) : null, reversedById: a.get("reversedById") ?? null, reverseReason: a.get("reverseReason") ?? null, supplierBill: a.get("supplierBillId") && billById.get(a.get("supplierBillId")) ? { id: a.get("supplierBillId"), number: billById.get(a.get("supplierBillId"))!.get("number"), supplierInvoiceNo: billById.get(a.get("supplierBillId"))!.get("supplierInvoiceNo") } : null, allocatedBy: userName(a.get("allocatedById")), reversedBy: userName(a.get("reversedById")) }))
    .sort((x, y) => x.allocatedAt.getTime() - y.allocatedAt.getTime());
  const refunds = refundSnap.docs.map((r) => ({ id: r.id, number: r.get("number") as string, amount: m2(r.get("amount")), status: r.get("status") as string, paymentDate: day(r.get("paymentDate"))!, _c: toDateReq(r.get("createdAt")).getTime() })).sort((a, b) => a._c - b._c).map(({ _c, ...x }) => x);
  const pr = proj(p.projectId);
  return {
    raApplications,
    payment: {
      ...p,
      paymentDate: day(p.paymentDate)!,
      cancelledAt: p.cancelledAt ? toDateReq(p.cancelledAt) : null,
      createdAt: toDateReq(p.createdAt),
      amount: m2(p.amount), tdsAmount: m2(p.tdsAmount), allocatedAmount: m2(p.allocatedAmount), refundedAmount: m2(p.refundedAmount),
      gross: addMoney(m2(p.amount), m2(p.tdsAmount)),
      party: party ? { id: party.id, code: party.code, name: party.name, gstin: party.gstin, stateCode: party.stateCode, address: party.address, city: party.city, phone: party.phone, email: party.email, whatsappNumber: party.whatsappNumber } : { id: p.partyId, code: "", name: "—", gstin: null, stateCode: null, address: null, city: null, phone: null, email: null, whatsappNumber: null },
      project: pr ? { id: pr.id, code: pr.code, name: pr.name } : null,
      createdBy: userName(p.createdById) ?? { fullName: "—" },
      cancelledBy: userName(p.cancelledById),
      refundOf: orig?.exists ? { id: orig.id, number: orig.get("number") as string } : null,
      po: po?.exists ? { id: po.id, number: po.get("number") as string } : null,
      refunds,
      allocations,
    },
    unallocated,
    can: {
      allocate: !isReceipt && can(actor, "payments.manage") && p.status === "POSTED" && !p.refundOfId && cmpMoney(unallocated, "0") > 0,
      refund: can(actor, "payments.manage") && p.direction === "IN" && p.status === "POSTED" && cmpMoney(unallocated, "0") > 0,
      reverse: isSuperAdmin(actor) && p.status === "POSTED",
      cancel: isSuperAdmin(actor) && p.status === "POSTED",
      requestChange: !isSuperAdmin(actor) && can(actor, "payments.manage") && p.status === "POSTED",
    },
  } as unknown as Awaited<ReturnType<Api["getPayment"]>>;
};

export const paymentAccess: Api["paymentAccess"] = async (actor, id): Promise<EntityAccess | null> => {
  if (!can(actor, "payments.view")) return null;
  const s = await ref(actor.organizationId, COL.payments, id).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) return null;
  return { projectId: s.get("projectId") ?? null, label: s.get("number"), canView: true, canUpload: can(actor, "payments.manage"), locked: s.get("status") === "CANCELLED" };
};

/** Unpaid certified running bills of a project (optionally one sales order), oldest first. */
export const outstandingRaBills: Api["outstandingRaBills"] = async (actor, partyId, projectId, soId) => {
  requirePermission(actor, "payments.view");
  const orgId = actor.organizationId;
  const s = await raSettlementFs(orgId, projectId);
  const snap = await col(orgId, COL.raBills).where("projectId", "==", projectId).get();
  const meta = new Map(snap.docs.filter((d) => s.bills.has(d.id) && d.get("partyId") === partyId && (!soId || d.get("soId") === soId)).map((d) => [d.id, d]));
  const soIds = [...new Set([...meta.values()].map((d) => d.get("soId")).filter(Boolean))] as string[];
  const sos = soIds.length ? await adminDb().getAll(...soIds.map((i) => ref(orgId, COL.salesOrders, i))) : [];
  const soNo = new Map(sos.map((x) => [x.id, x.get("number") as string]));
  return [...s.bills]
    .filter(([id]) => meta.has(id))
    .map(([id, b]) => {
      const m = meta.get(id)!;
      return { id, number: b.number, ref: `RA-${m.get("raNumber")}${m.get("soId") && soNo.get(m.get("soId")) ? ` · ${soNo.get(m.get("soId"))}` : ""}` as string | null, date: day(m.get("billDate"))!.toISOString(), dueDate: null as string | null, net: b.due, paid: b.paid, outstanding: subMoney(b.due, b.paid), project: null as string | null };
    })
    .filter((r) => cmpMoney(r.outstanding, "0") > 0);
};

export const paymentDefaultsFor: Api["paymentDefaultsFor"] = async (actor, direction, documentId) => {
  requirePermission(actor, "payments.manage");
  if (direction === "IN") return null;
  const s = await ref(actor.organizationId, COL.supplierBills, documentId).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) return null;
  return { partyId: s.get("partyId") as string, projectId: (s.get("projectId") ?? null) as string | null };
};

export { assertProjectUsableFs };

export const paymentSourceOf: Api["paymentSourceOf"] = async (actor, kind, id) => {
  const orgId = actor.organizationId;
  if (kind === "PO") {
    const s = await ref(orgId, COL.purchaseOrders, id).get();
    if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) return null;
    return { id, number: s.get("number"), partyId: s.get("partyId"), projectId: s.get("projectId") ?? null };
  }
  const s = await ref(orgId, COL.salesOrders, id).get();
  if (!s.exists || !(await requiredScopeFilter(actor))(s.get("projectId")) || !OPEN_SO.includes(s.get("status"))) return null;
  return { id, number: s.get("number"), partyId: s.get("partyId"), projectId: s.get("projectId") };
};
