import "server-only";
import { z } from "zod";
import { FieldValue, type DocumentData } from "firebase-admin/firestore";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { lockAttachmentsInTx } from "@/lib/firebase/attachments";
import { COL } from "@/lib/firebase/paths";
import { auditTx, claimUnique, col, deterministicUuid, newId, nowTs, ref, releaseUnique, str, toDate, toDateReq } from "@/lib/firebase/store";
import { usersById } from "@/lib/firebase/masters";
import { addMoney, cmpMoney, formatINR, subMoney } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { parseInput, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import { dec, enc, idemRef, partiesById, projectRefs, readIdempotent, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { moneyField, optMoney } from "@/modules/commercial/pricing";
import { storeEvidenceFs } from "@/modules/documents/attachments";
import type { EntityAccess } from "@/modules/documents/access";
import { registeredSnapshot, snapshotFrom } from "@/modules/parties/addresses";
import { RA_CERTIFIED, optDate, optId } from "./shared";

/**
 * External (Tally) invoice register — Firestore only (Batch 4).
 *
 * WATCON never generates official invoices. They are made in Tally; employees RECORD the actual invoice here:
 * its own number, date, amounts and the original PDF / image (mandatory, stored before the transaction and locked
 * inside it). A record is a REFERENCE: it never marks anything paid and never changes running-bill settlement —
 * client money is recorded only as client payments (ra-settlement). An ADVANCE record with no receipt behind it
 * is shown as "advance invoiced — payment not received".
 *
 * Rules
 *  - number unique per company + financial year (case-insensitive) — `uniques` guard in the same transaction,
 *    released on cancel; the same number in another financial year is allowed; repeat submit = one record.
 *  - total = taxable + CGST + SGST + IGST + other adjustments (exact); CGST/SGST and IGST are never both used.
 *  - running bills: Σ live allocations per bill ≤ the bill's value incl. GST; draft / cancelled bills refused.
 *  - advance / milestone: against a milestone of the order's (editable) payment schedule, within its amount.
 *  - contract ceiling: Σ live records of an order ≤ the confirmed order value.
 *  - a difference to the linked WATCON amounts needs a reconciliation note by `invoice.approve`; never adjusted.
 *  - cancel: Super Admin only, with a reason; allocations are reversed, never deleted.
 */

export const INVOICE_BASES = ["RUNNING_BILL", "ADVANCE", "MILESTONE", "OTHER"] as const;
export type InvoiceBasis = (typeof INVOICE_BASES)[number];
export const BASIS_LABELS: Record<InvoiceBasis, string> = { RUNNING_BILL: "Running bill(s)", ADVANCE: "Advance (payment schedule)", MILESTONE: "Payment milestone", OTHER: "Other (needs reconciliation)" };

export const SO_LIVE = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"] as const;
const RA_INVOICEABLE_OUT = ["DRAFT", "INTERNAL_REVIEW", "CANCELLED"] as const;
const max0 = (v: string) => (cmpMoney(v, "0") > 0 ? v : "0.00");
const m2 = (v: unknown) => dec.money(v ?? 0);
type D = DocumentData & { id: string };
const withId = (s: FirebaseFirestore.DocumentSnapshot): D => ({ ...s.data()!, id: s.id });

const signedMoney = z
  .union([z.string(), z.number(), z.null()])
  .optional()
  .transform((v) => (v === null || v === undefined || String(v).trim() === "" ? "0" : String(v).trim()))
  .pipe(z.string().regex(/^-?\d{1,14}(\.\d{1,2})?$/, "Amount: up to 2 decimals (use − for a deduction)."));

/** Indian financial year (April–March) of a YYYY-MM-DD date, e.g. 2026-12-01 → "2026-27". */
export function financialYearOf(date: string) {
  const [y, m] = date.split("-").map(Number);
  const start = m! >= 4 ? y! : y! - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}
const fyField = z
  .union([z.string().trim().regex(/^\d{4}-\d{2}$/, "Financial year like 2026-27."), z.literal(""), z.null()])
  .optional()
  .transform((v) => (v ? v : null));
const invoiceNo = text("Invoice number", 60).regex(/^[A-Za-z0-9][A-Za-z0-9/\-_. ]*$/, "Use the invoice number exactly as printed in Tally (letters, digits, / - _ .).");

export const invoiceRecordSchema = z.object({
  soId: uuid,
  basis: z.enum(INVOICE_BASES),
  milestoneId: optId,
  raAllocations: z.array(z.object({ raBillId: uuid, amount: moneyField.refine((v) => Number(v) > 0, "Must be greater than zero.") })).max(50).default([]),
  invoiceNumber: invoiceNo,
  invoiceDate: dateString,
  financialYear: fyField,
  taxable: optMoney,
  cgst: optMoney,
  sgst: optMoney,
  igst: optMoney,
  otherAdjustments: signedMoney,
  total: moneyField,
  dueDate: optDate,
  remarks: optionalText("Remarks", 2000),
  reconciliationNote: optionalText("Reconciliation note", 1000),
  idempotencyKey: z.string().trim().min(8).max(100),
});
export type InvoiceRecordInput = z.input<typeof invoiceRecordSchema>;
export type InvoiceRecordDocument = { fileName: string; bytes: Uint8Array };

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
export const invoiceGuardValue = (fy: string, number: string) => `${fy}|${clean(number)}`;

// ─────────────────────────── Positions ───────────────────────────

/** Value of a running bill as a payment claim, incl. GST (certified once certified, else claimed). */
export const raValueFs = (r: DocumentData) => addMoney((RA_CERTIFIED as readonly string[]).includes(r.status) ? m2(r.certifiedAmount) : m2(r.claimedAmount), m2(r.gstAmount));
const isLive = (r: DocumentData) => r.status !== "CANCELLED";

/** How much of each running bill is already covered by live invoice records (+ which records). */
export function raInvoicedFrom(records: D[]) {
  const out = new Map<string, { recorded: string; invoices: { id: string; number: string; amount: string }[] }>();
  for (const r of records.filter(isLive))
    for (const a of (r.raAllocations ?? []) as DocumentData[]) {
      if (a.reversedAt) continue;
      const e = out.get(a.raBillId) ?? out.set(a.raBillId, { recorded: "0.00", invoices: [] }).get(a.raBillId)!;
      e.recorded = addMoney(e.recorded, m2(a.amount));
      e.invoices.push({ id: r.id, number: r.number, amount: m2(a.amount) });
    }
  return out;
}

async function recordsOfSo(orgId: string, soId: string): Promise<D[]> {
  return (await col(orgId, COL.invoiceRecords).where("soId", "==", soId).get()).docs.map(withId);
}

/** Running bills of a sales order with value / invoiced / still to invoice (incl. GST). */
export async function soRaInvoicing(orgId: string, soId: string) {
  const [bills, recs] = await Promise.all([col(orgId, COL.raBills).where("soId", "==", soId).get(), recordsOfSo(orgId, soId)]);
  const pos = raInvoicedFrom(recs);
  return bills.docs
    .map(withId)
    .filter((r) => !(RA_INVOICEABLE_OUT as readonly string[]).includes(r.status))
    .sort((a, b) => (a.raNumber ?? 0) - (b.raNumber ?? 0))
    .map((r) => {
      const p = pos.get(r.id);
      const value = raValueFs(r);
      const invoiced = p?.recorded ?? "0.00";
      return { id: r.id as string, number: r.number as string, raNumber: (r.raNumber ?? 0) as number, status: r.status as string, billDate: toDateReq(r.billDate).toISOString(), isFinal: r.isFinal === true, value, netPayable: m2(r.netPayable), invoiced, remaining: max0(subMoney(value, invoiced)), legacyInvoice: null as string | null, recordedInvoices: p?.invoices ?? [] };
    });
}

/** Live Tally invoice total of an order and per-milestone usage. */
export function invoicedTotals(records: D[]) {
  const live = records.filter(isLive);
  const total = addMoney("0", ...live.map((r) => m2(r.total)));
  const byMilestone = new Map<string, string>();
  for (const r of live) if (r.milestoneId) byMilestone.set(r.milestoneId, addMoney(byMilestone.get(r.milestoneId) ?? "0", m2(r.total)));
  return { total, byMilestone };
}

/**
 * Money received for an order's advance — posted client receipts made against the order (cash + TDS − refunds).
 * An ADVANCE invoice record is never counted as received; only receipts are.
 */
export async function soReceiptsTotal(orgId: string, soId: string): Promise<string> {
  const snap = await col(orgId, COL.payments).where("soId", "==", soId).get();
  let t = "0.00";
  for (const d of snap.docs) {
    const p = d.data();
    if (p.direction !== "IN" || p.status !== "POSTED" || p.refundOfId) continue;
    t = addMoney(t, max0(subMoney(addMoney(m2(p.amount), m2(p.tdsAmount)), m2(p.refundedAmount))));
  }
  return t;
}

/** Per-record advance status: advance records oldest first take the order's receipts; the rest is "payment not received". */
export function advanceStatuses(records: D[], received: string) {
  const adv = records.filter((r) => isLive(r) && r.kind === "ADVANCE").sort((a, b) => String(a.invoiceDate).localeCompare(String(b.invoiceDate)) || toDateReq(a.createdAt).getTime() - toDateReq(b.createdAt).getTime());
  let left = received;
  const out = new Map<string, { status: "RECEIVED" | "PARTLY_RECEIVED" | "NOT_RECEIVED"; pending: string }>();
  for (const r of adv) {
    const total = m2(r.total);
    const take = cmpMoney(left, total) >= 0 ? total : left;
    left = subMoney(left, take);
    const pending = subMoney(total, take);
    out.set(r.id, { status: cmpMoney(pending, "0") === 0 ? "RECEIVED" : cmpMoney(take, "0") > 0 ? "PARTLY_RECEIVED" : "NOT_RECEIVED", pending });
  }
  return out;
}
export const advanceLabel = (a?: { status: string; pending: string }) => (!a || a.status === "RECEIVED" ? null : a.status === "PARTLY_RECEIVED" ? `Advance invoiced — ${formatINR(a.pending)} of payment not received` : "Advance invoiced — payment not received");

// ─────────────────────────── Record ───────────────────────────

export async function recordInvoiceRecord(actor: Actor, input: unknown, document: InvoiceRecordDocument | null | undefined) {
  requirePermission(actor, "invoice.manage", "You do not have permission to record invoice records.");
  const data = parseInput(invoiceRecordSchema, input);
  const orgId = actor.organizationId;
  const first = await readIdempotent(orgId, "invoice_record", data.idempotencyKey);
  if (first) return { id: first.id as string, number: first.number as string, discrepancy: (first.discrepancy ?? "0.00") as string };
  if (!document?.bytes?.length) throw new ValidationError("Upload the original invoice (PDF or photo) before saving.", { document: "Invoice document required." });

  const fy = financialYearOf(data.invoiceDate);
  if (data.financialYear && data.financialYear !== fy) throw new ValidationError(`An invoice dated ${data.invoiceDate} belongs to financial year ${fy}, not ${data.financialYear}.`, { financialYear: `Should be ${fy}.` });
  const gross = addMoney(data.taxable, data.cgst, data.sgst, data.igst);
  const expected = addMoney(gross, data.otherAdjustments);
  if (cmpMoney(expected, data.total) !== 0) throw new ValidationError(`Taxable + CGST + SGST + IGST + other adjustments = ${formatINR(expected)}, but the total entered is ${formatINR(data.total)}. Enter every amount exactly as on the invoice (round off / TCS / advance adjusted go in “Other adjustments”).`, { total: `Components add up to ${expected}.` });
  if (cmpMoney(data.total, "0") <= 0) throw new ValidationError("The invoice total must be more than zero.", { total: "Must be greater than zero." });
  if (cmpMoney(data.igst, "0") > 0 && cmpMoney(addMoney(data.cgst, data.sgst), "0") > 0) throw new ValidationError("An invoice has either CGST + SGST (same state) or IGST (other state), not both.", { igst: "Check the tax." });
  if (data.basis === "RUNNING_BILL" && !data.raAllocations.length) throw new ValidationError("Choose the running bill(s) this invoice is for.", { raAllocations: "Select at least one running bill." });
  if (data.basis !== "RUNNING_BILL" && data.raAllocations.length) throw new ValidationError("Running bills can only be linked to a running-bill invoice.", { basis: "Choose “Running bill(s)”." });
  if ((data.basis === "ADVANCE" || data.basis === "MILESTONE") && !data.milestoneId) throw new ValidationError("Choose the payment milestone of the sales order this invoice bills.", { milestoneId: "Required for advance / milestone invoices." });
  if (new Set(data.raAllocations.map((a) => a.raBillId)).size !== data.raAllocations.length) throw new ValidationError("A running bill is listed twice.", { raAllocations: "Duplicate running bill." });

  // Visibility + status before any byte is stored.
  const visible = await requiredScopeFilter(actor);
  const soPre = await ref(orgId, COL.salesOrders, data.soId).get();
  if (!soPre.exists || !visible(soPre.get("projectId"))) throw new NotFoundError("Sales order");
  if (!(SO_LIVE as readonly string[]).includes(soPre.get("status"))) throw new ValidationError(`${soPre.get("number")} is not a confirmed sales order. Invoice records are recorded against confirmed orders only.`, { soId: "Not confirmed." });
  const number = clean(data.invoiceNumber);
  const id = deterministicUuid("invoice-record", orgId, data.idempotencyKey);
  const projectId = soPre.get("projectId") as string;
  const ev = await storeEvidenceFs(actor, { entityType: "client_invoice", entityId: id, projectId, label: `Invoice ${number}`, category: "INVOICE_RECORD_FILE", description: `Original invoice ${number} (FY ${fy})`, fileName: document.fileName, bytes: document.bytes, idempotencyKey: `inv_${data.idempotencyKey}` });
  const parties = await partiesById(orgId);

  return adminDb().runTransaction(async (tx) => {
    const soRef = ref(orgId, COL.salesOrders, data.soId);
    const idem = await tx.get(idemRef(orgId, "invoice_record", data.idempotencyKey));
    if (idem.exists) return { id: idem.get("id") as string, number: idem.get("number") as string, discrepancy: (idem.get("discrepancy") ?? "0.00") as string };
    const soSnap = await tx.get(soRef);
    const so = soSnap.data()!;
    const recs = (await tx.get(col(orgId, COL.invoiceRecords).where("soId", "==", data.soId))).docs.map(withId);
    const writeGuard = await claimUnique(tx, orgId, "tally_invoice", invoiceGuardValue(fy, number), id, () => new ConflictError(`Invoice ${number} (FY ${fy}) is already recorded. An invoice number can be recorded only once per financial year.`, { invoiceNumber: "Already recorded." }));
    const raIds = data.raAllocations.map((a) => a.raBillId);
    const raSnaps = raIds.length ? await tx.getAll(...raIds.map((r) => ref(orgId, COL.raBills, r))) : [];

    const totals = invoicedTotals(recs);
    const left = max0(subMoney(m2(so.total), totals.total));
    if (cmpMoney(data.total, left) > 0) throw new ValidationError(`${so.number} is ${formatINR(m2(so.total))}; ${formatINR(totals.total)} is already invoiced, so only ${formatINR(left)} can still be invoiced. If the invoice adjusts an earlier advance, enter that as a negative “other adjustment”; if the order value changed, amend the sales order first.`, { total: `Max ${left}.` });

    let milestoneId: string | null = null;
    let discrepancy = "0.00";
    let linkedLabel = "";
    if (data.basis === "ADVANCE" || data.basis === "MILESTONE") {
      const m = ((so.milestones ?? []) as DocumentData[]).find((x) => x.id === data.milestoneId);
      if (!m) throw new ValidationError(`That milestone is not on ${so.number}'s payment schedule.`, { milestoneId: "Not on this order." });
      if (data.basis === "ADVANCE" && !["ADVANCE", "ON_ORDER"].includes(m.trigger)) throw new ValidationError(`“${m.label}” is not an advance milestone. Choose “Payment milestone” as the basis, or pick the advance milestone.`, { milestoneId: "Not an advance." });
      const used = totals.byMilestone.get(m.id) ?? "0.00";
      const mLeft = max0(subMoney(m2(m.amount), used));
      if (cmpMoney(data.total, mLeft) > 0) throw new ValidationError(`“${m.label}” is ${formatINR(m2(m.amount))} on the payment schedule; ${formatINR(used)} is already invoiced, so at most ${formatINR(mLeft)} can be invoiced against it.`, { total: `Max ${mLeft} for this milestone.` });
      milestoneId = m.id;
      linkedLabel = ` for milestone “${m.label}”`;
    }
    const allocRows: { raBillId: string; amount: string; label: string }[] = [];
    if (data.basis === "RUNNING_BILL") {
      const pos = raInvoicedFrom(recs);
      for (const [i, a] of data.raAllocations.entries()) {
        const rs = raSnaps[i]!;
        const r = rs.exists ? withId(rs) : null;
        if (!r || r.soId !== data.soId) throw new ValidationError(`A running bill does not belong to ${so.number}.`, { [`raAllocations.${i}.raBillId`]: "Other order." });
        if ((RA_INVOICEABLE_OUT as readonly string[]).includes(r.status)) throw new ValidationError(`${r.number} (RA-${r.raNumber}) is ${r.status === "CANCELLED" ? "cancelled" : "not submitted to the client yet"}.`, { [`raAllocations.${i}.raBillId`]: "Not invoiceable." });
        const value = raValueFs(r);
        const done = pos.get(r.id)?.recorded ?? "0.00";
        const rLeft = max0(subMoney(value, done));
        if (cmpMoney(a.amount, rLeft) > 0) throw new ValidationError(`${r.number} (RA-${r.raNumber}) is ${formatINR(value)} incl. GST and ${formatINR(done)} of it is already on invoice records — only ${formatINR(rLeft)} can still be allocated.`, { [`raAllocations.${i}.amount`]: `Max ${rLeft}.` });
        allocRows.push({ raBillId: r.id, amount: a.amount, label: `RA-${r.raNumber} ${r.number}` });
      }
      const allocated = addMoney("0", ...allocRows.map((a) => a.amount));
      if (cmpMoney(allocated, gross) > 0) throw new ValidationError(`The running-bill amounts (${formatINR(allocated)}) are more than the invoice's taxable value + tax (${formatINR(gross)}).`, { raAllocations: "More than the invoice." });
      discrepancy = subMoney(gross, allocated);
      linkedLabel = ` for ${allocRows.map((a) => a.label).join(", ")}`;
    } else if (data.basis === "OTHER") {
      discrepancy = gross;
      linkedLabel = " (not linked to a running bill or milestone)";
    }
    let reconciled = false;
    if (cmpMoney(discrepancy, "0") !== 0) {
      if (!data.reconciliationNote) throw new ValidationError(`The invoice (${formatINR(gross)} before adjustments) differs from the WATCON amount it is linked to by ${formatINR(discrepancy)}. Explain the difference in the reconciliation note — the invoice amounts are kept as they are.`, { reconciliationNote: "Explain the difference." });
      requirePermission(actor, "invoice.approve", "Only a user who may reconcile invoices can record an invoice that differs from WATCON's amounts.");
      reconciled = true;
    }
    const party = parties.get(so.partyId);
    let due: string | null = data.dueDate;
    if (!due && party?.paymentTermsDays !== null && party?.paymentTermsDays !== undefined) {
      const d = new Date(`${data.invoiceDate}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + party.paymentTermsDays);
      due = d.toISOString().slice(0, 10);
    }
    const now = nowTs();
    const kind = data.basis === "ADVANCE" ? "ADVANCE" : data.basis === "RUNNING_BILL" ? "MATERIAL" : data.basis === "MILESTONE" ? "MILESTONE" : "OTHER";
    tx.create(ref(orgId, COL.invoiceRecords, id), {
      organizationId: orgId,
      number,
      source: "EXTERNAL",
      kind,
      externalBasis: data.basis,
      status: "ISSUED",
      financialYear: fy,
      projectId: so.projectId,
      partyId: so.partyId,
      clientPoId: so.clientPoId ?? null,
      soId: data.soId,
      milestoneId,
      invoiceDate: data.invoiceDate,
      dueDate: due,
      // The order's place of supply and bill-to (frozen here); orders made before the address book: the client's.
      placeOfSupply: str(so.placeOfSupply) ?? snapshotFrom(so.billTo)?.stateCode ?? party?.stateCode ?? null,
      billTo: snapshotFrom(so.billTo) ?? (party ? registeredSnapshot(party) : null),
      taxMode: cmpMoney(data.igst, "0") > 0 ? "INTER" : "INTRA",
      taxable: enc.money(data.taxable),
      cgst: enc.money(data.cgst),
      sgst: enc.money(data.sgst),
      igst: enc.money(data.igst),
      otherAdjustments: enc.money(data.otherAdjustments),
      total: enc.money(data.total),
      discrepancyAmount: enc.money(discrepancy),
      discrepancy,
      reconciliationNote: reconciled ? data.reconciliationNote : null,
      reconciledById: reconciled ? actor.id : null,
      reconciledAt: reconciled ? now : null,
      notes: data.remarks,
      statusNote: null,
      idempotencyKey: data.idempotencyKey,
      raAllocations: allocRows.map((a) => ({ id: newId(), raBillId: a.raBillId, amount: enc.money(a.amount), createdById: actor.id, createdAt: now, reversedAt: null })),
      raBillIds: allocRows.map((a) => a.raBillId),
      version: 1,
      createdById: actor.id,
      issuedById: actor.id,
      issuedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    tx.set(idemRef(orgId, "invoice_record", data.idempotencyKey), { id, number, discrepancy, createdAt: now });
    tx.update(soRef, { invoiceSeq: FieldValue.increment(1) });
    writeGuard();
    lockAttachmentsInTx(tx, orgId, [ev.id]);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "invoice.record_created", entityType: "client_invoice", entityId: id, projectId, summary: `Recorded invoice ${number} (FY ${fy}) on ${so.number}${linkedLabel} – ${formatINR(data.total)}${reconciled ? `; differs by ${formatINR(discrepancy)}: ${data.reconciliationNote}` : ""}` });
    return { id, number, discrepancy };
  });
}

/**
 * Cancels a recorded invoice (wrong order, or cancelled in Tally). Super Admin only, with a reason. Running-bill
 * allocations are reversed (never deleted), so the bill amount is free again and the number may be recorded again.
 */
export async function cancelInvoiceRecord(actor: Actor, id: string, version: number, reason: string | null | undefined) {
  requireSuperAdmin(actor, "cancel or correct a recorded invoice");
  if (!reason?.trim()) throw new ValidationError("Give a reason for cancelling.", { note: "Reason required." });
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  await adminDb().runTransaction(async (tx) => {
    const r = ref(orgId, COL.invoiceRecords, id);
    const s = await tx.get(r);
    if (!s.exists || !visible(s.get("projectId"))) throw new NotFoundError("Invoice");
    const notes = await tx.get(col(orgId, COL.adjustmentNotes).where("clientInvoiceId", "==", id));
    if (s.get("version") !== version) throw new ConflictError("This invoice was changed by someone else. Reload and try again.");
    if (s.get("status") === "CANCELLED") throw new ValidationError("This invoice record is already cancelled.");
    if (notes.docs.some((n) => n.get("status") === "APPROVED")) throw new ValidationError("Credit notes are recorded against this invoice. Cancel them first.");
    const now = nowTs();
    tx.update(r, { status: "CANCELLED", statusNote: reason.trim(), raAllocations: ((s.get("raAllocations") ?? []) as DocumentData[]).map((a) => (a.reversedAt ? a : { ...a, reversedAt: now })), version: FieldValue.increment(1), updatedAt: now });
    releaseUnique(tx, orgId, "tally_invoice", invoiceGuardValue(s.get("financialYear"), s.get("number")));
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "invoice.record_cancelled", entityType: "client_invoice", entityId: id, projectId: s.get("projectId"), summary: `Cancelled invoice record ${s.get("number")} (FY ${s.get("financialYear")}) – ${reason.trim()}` });
  });
}

// ─────────────────────────── Queries ───────────────────────────

/** Form data: confirmed orders of the project and, for the chosen order, its bills, milestones and ceilings. */
export async function invoiceRecordPrefill(actor: Actor, opts: { projectId?: string | null; soId?: string | null }) {
  requirePermission(actor, "invoice.manage", "You do not have permission to record invoice records.");
  const orgId = actor.organizationId;
  const [visible, refs, parties, sos] = await Promise.all([requiredScopeFilter(actor), projectRefs(orgId), partiesById(orgId), col(orgId, COL.salesOrders).where("status", "in", [...SO_LIVE]).get()]);
  const orders = sos.docs.map(withId).filter((o) => visible(o.projectId) && (!opts.projectId || o.projectId === opts.projectId)).sort((a, b) => String(b.orderDate).localeCompare(String(a.orderDate))).slice(0, 300);
  const list = orders.map((o) => ({ id: o.id as string, number: o.number as string, total: m2(o.total), project: refs(o.projectId)!, client: parties.get(o.partyId)?.name ?? "" }));
  if (!opts.soId) return { orders: list, order: null as null, canReconcile: can(actor, "invoice.approve") };
  const so = orders.find((o) => o.id === opts.soId) ?? (() => { throw new NotFoundError("Sales order"); })();
  const recs = await recordsOfSo(orgId, so.id);
  const [ras, pay] = await Promise.all([soRaInvoicing(orgId, so.id), soReceiptsTotal(orgId, so.id)]);
  const tot = invoicedTotals(recs);
  const party = parties.get(so.partyId);
  return {
    orders: list,
    order: {
      id: so.id as string,
      number: so.number as string,
      confirmed: true,
      project: refs(so.projectId)!,
      client: party?.name ?? "",
      clientState: str(so.placeOfSupply) ?? snapshotFrom(so.billTo)?.stateCode ?? party?.stateCode ?? null,
      paymentTermsDays: party?.paymentTermsDays ?? null,
      total: m2(so.total),
      invoiced: tot.total,
      remaining: max0(subMoney(m2(so.total), tot.total)),
      /** Money actually received for this order (client payments) — not invoices. */
      advanceHeld: pay,
      runningBills: ras,
      milestones: (((so.milestones ?? []) as DocumentData[]).slice().sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))).map((m) => ({ id: m.id as string, label: m.label as string, trigger: m.trigger as string, amount: m2(m.amount), invoiced: tot.byMilestone.get(m.id) ?? "0.00", remaining: max0(subMoney(m2(m.amount), tot.byMilestone.get(m.id) ?? "0.00")) })),
    },
    canReconcile: can(actor, "invoice.approve"),
  };
}

export const invoiceRecordListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.enum(["ISSUED", "CANCELLED"]).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  soId: uuid.optional().catch(undefined),
  fy: z.string().regex(/^\d{4}-\d{2}$/).optional().catch(undefined),
  discrepancy: z.enum(["1"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(25).default(25),
});

const has = (h: string | null | undefined, n: string) => (h ?? "").toLowerCase().includes(n.toLowerCase());

/** External Invoice Register (reference records; payments are shown on running bills / accounts). */
export async function listInvoiceRecords(actor: Actor, raw: unknown) {
  requirePermission(actor, "invoice.view");
  const q = invoiceRecordListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const [visible, refs, parties, snap, sos] = await Promise.all([requiredScopeFilter(actor), projectRefs(orgId), partiesById(orgId), col(orgId, COL.invoiceRecords).get(), col(orgId, COL.salesOrders).get()]);
  const soNo = new Map(sos.docs.map((d) => [d.id, d.get("number") as string]));
  const base = snap.docs.map(withId).filter((r) => visible(r.projectId) && (!q.projectId || r.projectId === q.projectId) && (!q.soId || r.soId === q.soId));
  const rows = base
    .filter((r) => (!q.status || r.status === q.status) && (!q.fy || r.financialYear === q.fy) && (!q.discrepancy || (r.status !== "CANCELLED" && (r.discrepancyAmount ?? 0) !== 0)) && (!q.q || has(r.number, q.q) || has(parties.get(r.partyId)?.name, q.q) || has(soNo.get(r.soId), q.q)))
    .sort((a, b) => String(b.invoiceDate).localeCompare(String(a.invoiceDate)) || toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime());
  const liveAll = base.filter(isLive);
  // Advance status per order (receipts are money; the invoice is only a reference).
  const advSos = [...new Set(liveAll.filter((r) => r.kind === "ADVANCE").map((r) => r.soId as string))];
  const advance = new Map<string, { status: string; pending: string }>();
  let advancePending = "0.00";
  for (const so of advSos) {
    const st = advanceStatuses(liveAll.filter((r) => r.soId === so), await soReceiptsTotal(orgId, so));
    for (const [id, a] of st) {
      advance.set(id, a);
      advancePending = addMoney(advancePending, a.pending);
    }
  }
  const paged = rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
  return {
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    query: q,
    summary: {
      count: liveAll.length,
      invoiced: addMoney("0", ...liveAll.map((r) => m2(r.total))),
      advanceNotReceived: advancePending,
      withDifferences: liveAll.filter((r) => (r.discrepancyAmount ?? 0) !== 0).length,
    },
    rows: paged.map((r) => ({
      id: r.id as string,
      number: r.number as string,
      financialYear: r.financialYear as string,
      basis: r.externalBasis as InvoiceBasis,
      status: r.status as string,
      invoiceDate: toDateReq(r.invoiceDate).toISOString(),
      dueDate: toDate(r.dueDate)?.toISOString() ?? null,
      total: m2(r.total),
      discrepancy: m2(r.discrepancyAmount),
      advanceNote: r.status === "CANCELLED" ? null : advanceLabel(advance.get(r.id)),
      project: refs(r.projectId)!,
      party: { id: r.partyId as string, name: parties.get(r.partyId)?.name ?? "" },
      so: soNo.has(r.soId) ? { id: r.soId as string, number: soNo.get(r.soId)! } : null,
      runningBills: ((r.raAllocations ?? []) as DocumentData[]).filter((a) => !a.reversedAt).map((a) => a.raBillId as string),
    })),
  };
}

export async function getInvoiceRecord(actor: Actor, id: string) {
  requirePermission(actor, "invoice.view");
  const orgId = actor.organizationId;
  const [visible, refs, parties, users, s] = await Promise.all([requiredScopeFilter(actor), projectRefs(orgId), partiesById(orgId), usersById(orgId), ref(orgId, COL.invoiceRecords, id).get()]);
  if (!s.exists || !visible(s.get("projectId"))) throw new NotFoundError("Invoice");
  const inv = withId(s);
  const [so, notes, bills, recs, received] = await Promise.all([
    ref(orgId, COL.salesOrders, inv.soId).get(),
    col(orgId, COL.adjustmentNotes).where("clientInvoiceId", "==", id).get(),
    inv.raBillIds?.length ? Promise.all((inv.raBillIds as string[]).map((b) => ref(orgId, COL.raBills, b).get())) : Promise.resolve([]),
    recordsOfSo(orgId, inv.soId),
    soReceiptsTotal(orgId, inv.soId),
  ]);
  const live = inv.status !== "CANCELLED";
  const liveNotes = notes.docs.filter((n) => n.get("status") !== "CANCELLED").map((n) => ({ id: n.id, number: n.get("number") as string, noteType: n.get("noteType") as string, total: m2(n.get("total")), status: n.get("status") as string, partyNoteRef: (n.get("partyNoteRef") ?? null) as string | null }));
  const credited = addMoney("0", ...liveNotes.filter((n) => n.status === "APPROVED").map((n) => n.total));
  const balance = live ? max0(subMoney(m2(inv.total), credited)) : "0.00";
  const milestone = ((so.get("milestones") ?? []) as DocumentData[]).find((m) => m.id === inv.milestoneId);
  const billMap = new Map(bills.filter((b) => b.exists).map((b) => [b.id, withId(b)]));
  const adv = advanceLabel(advanceStatuses(recs, received).get(id));
  return {
    invoice: {
      id,
      number: inv.number as string,
      financialYear: inv.financialYear as string,
      basis: inv.externalBasis as InvoiceBasis,
      status: inv.status as string,
      statusNote: (inv.statusNote ?? null) as string | null,
      version: inv.version as number,
      invoiceDate: toDateReq(inv.invoiceDate).toISOString(),
      dueDate: toDate(inv.dueDate)?.toISOString() ?? null,
      taxable: m2(inv.taxable),
      cgst: m2(inv.cgst),
      sgst: m2(inv.sgst),
      igst: m2(inv.igst),
      otherAdjustments: m2(inv.otherAdjustments),
      total: m2(inv.total),
      /** Credit notes recorded against this invoice (reference); payments are shown on the order's running bills. */
      credited,
      balance,
      advanceNote: live ? adv : null,
      discrepancy: m2(inv.discrepancyAmount),
      reconciliationNote: (inv.reconciliationNote ?? null) as string | null,
      reconciledBy: inv.reconciledById ? (users.get(inv.reconciledById)?.fullName ?? null) : null,
      reconciledAt: toDate(inv.reconciledAt)?.toISOString() ?? null,
      remarks: (inv.notes ?? null) as string | null,
      recordedBy: users.get(inv.createdById)?.fullName ?? "—",
      recordedAt: toDateReq(inv.createdAt).toISOString(),
      project: refs(inv.projectId)!,
      party: { id: inv.partyId as string, name: parties.get(inv.partyId)?.name ?? "", gstin: parties.get(inv.partyId)?.gstin ?? null },
      so: so.exists ? { id: so.id, number: so.get("number") as string, total: m2(so.get("total")) } : null,
      milestone: milestone ? { id: milestone.id as string, label: milestone.label as string, amount: m2(milestone.amount) } : null,
      runningBills: ((inv.raAllocations ?? []) as DocumentData[]).map((a) => {
        const b = billMap.get(a.raBillId);
        return { id: a.raBillId as string, number: (b?.number ?? "—") as string, raNumber: (b?.raNumber ?? 0) as number, status: (b?.status ?? "—") as string, value: b ? raValueFs(b) : "0.00", amount: m2(a.amount), reversed: !!a.reversedAt };
      }),
      notes: liveNotes,
    },
    can: {
      creditNote: can(actor, "invoice.manage") && live && cmpMoney(balance, "0") > 0,
      cancel: actor.role === "SUPER_ADMIN" && live && !liveNotes.some((n) => n.status === "APPROVED"),
      requestChange: actor.role !== "SUPER_ADMIN" && live && (can(actor, "invoice.manage") || can(actor, "invoice.approve")),
    },
  };
}

export async function invoiceRecordAccess(actor: Actor, id: string): Promise<EntityAccess | null> {
  if (!can(actor, "invoice.view")) return null;
  const s = await ref(actor.organizationId, COL.invoiceRecords, id).get();
  if (!s.exists || !(await requiredScopeFilter(actor))(s.get("projectId"))) return null;
  return { projectId: s.get("projectId"), label: `Invoice ${s.get("number")}`, canView: true, canUpload: can(actor, "invoice.manage") && s.get("status") !== "CANCELLED", locked: true };
}

/** Live Tally invoices of a project / order for accounts figures (reference totals, never money received). */
export async function tallySummary(orgId: string, scope: { projectId?: string; soId?: string }) {
  const q = scope.soId ? col(orgId, COL.invoiceRecords).where("soId", "==", scope.soId) : col(orgId, COL.invoiceRecords).where("projectId", "==", scope.projectId!);
  const recs = (await q.get()).docs.map(withId);
  const live = recs.filter(isLive);
  const credit = await (scope.soId ? col(orgId, COL.adjustmentNotes).where("soId", "==", scope.soId) : col(orgId, COL.adjustmentNotes).where("projectId", "==", scope.projectId!)).get();
  const creditNotes = addMoney("0", ...credit.docs.filter((n) => n.get("partyRole") === "CLIENT" && n.get("status") === "APPROVED" && n.get("clientInvoiceId")).map((n) => m2(n.get("total"))));
  const soIds = [...new Set(live.filter((r) => r.kind === "ADVANCE").map((r) => r.soId as string))];
  let advanceInvoiced = "0.00";
  let advanceNotReceived = "0.00";
  for (const so of soIds) {
    const st = advanceStatuses(live.filter((r) => r.soId === so), await soReceiptsTotal(orgId, so));
    for (const r of live.filter((x) => x.soId === so && x.kind === "ADVANCE")) {
      advanceInvoiced = addMoney(advanceInvoiced, m2(r.total));
      advanceNotReceived = addMoney(advanceNotReceived, st.get(r.id)?.pending ?? "0.00");
    }
  }
  return { count: live.length, invoiced: addMoney("0", ...live.map((r) => m2(r.total))), creditNotes, advanceInvoiced, advanceNotReceived };
}
