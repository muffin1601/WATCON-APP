import "server-only";
import { z } from "zod";
import { FieldValue, type DocumentData } from "firebase-admin/firestore";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { lockAttachmentsInTx } from "@/lib/firebase/attachments";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, claimUnique, col, deterministicUuid, nowTs, ref, releaseUnique, toDateReq } from "@/lib/firebase/store";
import { addMoney, cmpMoney, formatINR, subMoney } from "@/lib/money";
import type { Actor } from "@/lib/permissions/definitions";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { parseInput, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import { dec, enc, idemRef, readIdempotent, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { moneyField, optMoney } from "@/modules/commercial/pricing";
import { storeEvidenceFs } from "@/modules/documents/attachments";
import { financialYearOf, type InvoiceRecordDocument } from "./invoice-record";
import { shortageCredit } from "./so-running-bill.shared";
import { soBillingPositionFs } from "./so-running-bill.fs";

/**
 * Client credit notes made in Tally are RECORDED here — WATCON never creates an official one (Firestore only).
 * Number, date, amounts and the original document (mandatory) are entered as issued; the note is set against one
 * invoice record of the order (never above the invoice's remaining value). For the shortage / return of a FINAL
 * running bill, notes recorded against that bill can never add up to more than the credit still required (the same
 * shortage is never adjusted twice). The credit-note number is unique per company + financial year (live notes).
 * Repeat submit (idempotency key) records one note; cancelling is Super Admin only (`cancelClientCreditNote`).
 */

type D = DocumentData & { id: string };
const m2 = (v: unknown) => dec.money(v ?? 0);
const max0 = (v: string) => (cmpMoney(v, "0") > 0 ? v : "0.00");
const withId = (s: FirebaseFirestore.DocumentSnapshot): D => ({ ...s.data()!, id: s.id });
const clean = (s: string) => s.replace(/\s+/g, " ").trim();
export const creditGuardValue = (fy: string, ref_: string) => `${fy}|${clean(ref_)}`;

const schema = z.object({
  invoiceId: uuid,
  raBillId: uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  creditNoteNumber: text("Credit note number", 60),
  noteDate: dateString,
  taxable: moneyField.refine((v) => Number(v) > 0, "Must be greater than zero."),
  taxAmount: optMoney,
  reason: optionalText("Reason", 500),
  idempotencyKey: z.string().trim().min(8).max(100),
});

/** Credit still required for a final running bill: shortage / return (live) less credit notes already recorded. */
export async function creditRequirement(orgId: string, raBillId: string, tx?: FirebaseFirestore.Transaction | null) {
  const bs = await (tx ? tx.get(ref(orgId, COL.raBills, raBillId)) : ref(orgId, COL.raBills, raBillId).get());
  if (!bs.exists) return null;
  const bill = withId(bs);
  if (!bill.soId || !bill.isFinal || bill.status === "CANCELLED") return null;
  const live = shortageCredit((await soBillingPositionFs(tx ?? null, orgId, bill.soId)).lines);
  const stored = m2(bill.shortageCredit);
  const required = cmpMoney(live.amount, "0") > 0 ? live.amount : stored;
  const q = col(orgId, COL.adjustmentNotes).where("raBillId", "==", raBillId);
  const notes = (await (tx ? tx.get(q) : q.get())).docs.map(withId).filter((n) => n.status !== "CANCELLED").sort((a, b) => String(a.noteDate).localeCompare(String(b.noteDate)));
  const recorded = addMoney("0", ...notes.filter((n) => n.status === "APPROVED").map((n) => m2(n.total)));
  const remaining = max0(subMoney(required, recorded));
  return { billId: bill.id as string, billNumber: bill.number as string, raNumber: (bill.raNumber ?? 0) as number, soId: bill.soId as string, required, recorded, remaining, note: live.note, notes: notes.map((n) => ({ id: n.id as string, number: n.number as string, reference: (n.partyNoteRef ?? null) as string | null, date: toDateReq(n.noteDate).toISOString(), total: m2(n.total), status: n.status as string, invoice: n.clientInvoiceId ? { id: n.clientInvoiceId as string, number: "" } : null })) };
}

export async function recordClientCreditNote(actor: Actor, input: unknown, document: InvoiceRecordDocument | null | undefined) {
  requirePermission(actor, "invoice.manage", "You do not have permission to record credit notes.");
  const data = parseInput(schema, input);
  const orgId = actor.organizationId;
  const first = await readIdempotent(orgId, "credit_note_record", data.idempotencyKey);
  if (first) return { id: first.id as string, number: first.number as string };
  if (!document?.bytes?.length) throw new ValidationError("Upload the original credit note (PDF or photo) before saving.", { document: "Credit note document required." });
  const fy = financialYearOf(data.noteDate);
  const total = addMoney(data.taxable, data.taxAmount);
  const refNo = clean(data.creditNoteNumber);
  const visible = await requiredScopeFilter(actor);
  const invPre = await ref(orgId, COL.invoiceRecords, data.invoiceId).get();
  if (!invPre.exists || !visible(invPre.get("projectId"))) throw new NotFoundError("Invoice");
  const id = deterministicUuid("credit-note-record", orgId, data.idempotencyKey);
  const ev = await storeEvidenceFs(actor, { entityType: "adjustment_note", entityId: id, projectId: invPre.get("projectId"), label: `credit note ${refNo}`, category: "CREDIT_NOTE_FILE", description: `Original credit note ${refNo} (FY ${fy})`, fileName: document.fileName, bytes: document.bytes, idempotencyKey: `cn_${data.idempotencyKey}` });

  return adminDb().runTransaction(async (tx) => {
    const idem = await tx.get(idemRef(orgId, "credit_note_record", data.idempotencyKey));
    if (idem.exists) return { id: idem.get("id") as string, number: idem.get("number") as string };
    const invSnap = await tx.get(ref(orgId, COL.invoiceRecords, data.invoiceId));
    const inv = withId(invSnap);
    const notes = (await tx.get(col(orgId, COL.adjustmentNotes).where("clientInvoiceId", "==", data.invoiceId))).docs.map(withId);
    if (inv.status !== "ISSUED") throw new ValidationError(`Invoice ${inv.number} is cancelled, so a credit note cannot be recorded against it.`, { invoiceId: "Not open." });
    const credited = addMoney("0", ...notes.filter((n) => n.status === "APPROVED").map((n) => m2(n.total)));
    const room = max0(subMoney(m2(inv.total), credited));
    if (cmpMoney(total, room) > 0) throw new ValidationError(`The credit note (${formatINR(total)}) is more than the ${formatINR(room)} still open on invoice ${inv.number}.`, { taxable: "More than the invoice balance." });
    let raBillId: string | null = null;
    let label = "";
    if (data.raBillId) {
      const req = await creditRequirement(orgId, data.raBillId, tx);
      if (!req) throw new ValidationError("That running bill is not a live final bill.", { raBillId: "Not a final bill." });
      if (req.soId !== inv.soId) throw new ValidationError("The invoice and the running bill belong to different sales orders.", { raBillId: "Other order." });
      if (cmpMoney(total, req.remaining) > 0) throw new ValidationError(`Only ${formatINR(req.remaining)} of credit is still required for ${req.billNumber} (required ${formatINR(req.required)}, already recorded ${formatINR(req.recorded)}). This would adjust the shortage twice.`, { taxable: `Max ${req.remaining}.` });
      raBillId = req.billId;
      label = ` for the shortage on RA-${req.raNumber} ${req.billNumber}`;
    }
    const writeGuard = await claimUnique(tx, orgId, "client_credit_note", creditGuardValue(fy, refNo), id, () => new ConflictError(`Credit note ${refNo} (FY ${fy}) is already recorded.`, { creditNoteNumber: "Already recorded." }));
    const date = new Date(`${data.noteDate}T00:00:00Z`);
    const number = await allocateDocNumber(tx, orgId, "CN", date);
    const rate = cmpMoney(data.taxable, "0") > 0 ? Math.min(100, Math.round((Number(data.taxAmount) / Number(data.taxable)) * 10000) / 100) : 0;
    const now = nowTs();
    tx.create(ref(orgId, COL.adjustmentNotes, id), {
      organizationId: orgId,
      number,
      source: "EXTERNAL",
      noteType: "CREDIT",
      partyRole: "CLIENT",
      partyId: inv.partyId,
      projectId: inv.projectId,
      soId: inv.soId,
      supplierBillId: null,
      clientInvoiceId: inv.id,
      invoiceRecordId: inv.id,
      raBillId,
      financialYear: fy,
      noteDate: data.noteDate,
      partyNoteRef: refNo,
      reason: (data.reason ?? "Credit note recorded from Tally").slice(0, 500),
      taxMode: inv.taxMode ?? "INTRA",
      taxable: enc.money(data.taxable),
      gstRate: enc.pct(rate.toFixed(2)),
      taxAmount: enc.money(data.taxAmount),
      total: enc.money(total),
      status: "APPROVED",
      version: 1,
      createdById: actor.id,
      approvedById: actor.id,
      approvedAt: now,
      createdAt: now,
    });
    tx.set(idemRef(orgId, "credit_note_record", data.idempotencyKey), { id, number, createdAt: now });
    writeGuard();
    lockAttachmentsInTx(tx, orgId, [ev.id]);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "note.recorded", entityType: "adjustment_note", entityId: id, projectId: inv.projectId, summary: `Recorded credit note ${refNo} (FY ${fy}) of ${formatINR(total)} against invoice ${inv.number}${label}` });
    return { id, number };
  });
}

/** Cancels a recorded client credit note (Super Admin only, with a reason): frees the invoice balance and the shortage credit. */
export async function cancelClientCreditNote(actor: Actor, id: string, version: number, reason: string | null | undefined) {
  requireSuperAdmin(actor, "cancel an applied credit note");
  if (!reason?.trim()) throw new ValidationError("Give a reason for cancelling.", { note: "Reason required." });
  const orgId = actor.organizationId;
  await adminDb().runTransaction(async (tx) => {
    const r = ref(orgId, COL.adjustmentNotes, id);
    const s = await tx.get(r);
    if (!s.exists || s.get("partyRole") !== "CLIENT") throw new NotFoundError("Credit note");
    if (s.get("version") !== version) throw new ConflictError("This note was changed by someone else. Reload and try again.");
    if (s.get("status") === "CANCELLED") throw new ValidationError("This credit note is already cancelled.");
    tx.update(r, { status: "CANCELLED", statusNote: reason.trim(), version: FieldValue.increment(1) });
    releaseUnique(tx, orgId, "client_credit_note", creditGuardValue(s.get("financialYear"), s.get("partyNoteRef")));
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "note.cancelled", entityType: "adjustment_note", entityId: id, projectId: s.get("projectId"), summary: `Cancelled credit note ${s.get("partyNoteRef")} – ${reason.trim()}` });
  });
}

/** Open invoice records of an order a credit note can be set against, plus the credit still required for its final bill. */
export async function creditNoteContext(actor: Actor, opts: { soId?: string | null; invoiceId?: string | null }) {
  requirePermission(actor, "invoice.view");
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  let soId = opts.soId ?? null;
  if (!soId && opts.invoiceId) {
    const s = await ref(orgId, COL.invoiceRecords, opts.invoiceId).get();
    if (s.exists && visible(s.get("projectId"))) soId = s.get("soId");
  }
  if (!soId) return { invoices: [] as { id: string; number: string; outstanding: string }[], finalBill: null as Awaited<ReturnType<typeof creditRequirement>> };
  const [invs, notes, finals] = await Promise.all([col(orgId, COL.invoiceRecords).where("soId", "==", soId).get(), col(orgId, COL.adjustmentNotes).where("soId", "==", soId).get(), col(orgId, COL.raBills).where("soId", "==", soId).where("isFinal", "==", true).get()]);
  const credited = new Map<string, string>();
  for (const n of notes.docs) if (n.get("status") === "APPROVED" && n.get("clientInvoiceId")) credited.set(n.get("clientInvoiceId"), addMoney(credited.get(n.get("clientInvoiceId")) ?? "0", m2(n.get("total"))));
  const invoices = invs.docs
    .map(withId)
    .filter((i) => i.status === "ISSUED" && visible(i.projectId))
    .map((i) => ({ id: i.id as string, number: i.number as string, outstanding: max0(subMoney(m2(i.total), credited.get(i.id) ?? "0")) }))
    .filter((i) => cmpMoney(i.outstanding, "0") > 0);
  const fin = finals.docs.find((d) => d.get("status") !== "CANCELLED");
  return { invoices, finalBill: fin ? await creditRequirement(orgId, fin.id) : null };
}
