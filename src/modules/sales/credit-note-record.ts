import "server-only";
import { z } from "zod";
import { writeAudit } from "@/lib/audit";
import { db, type Prisma, type Tx } from "@/lib/db";
import { nextDocNumber } from "@/lib/doc-numbering";
import { ConflictError, NotFoundError, ValidationError, isUniqueViolation } from "@/lib/errors";
import { addMoney, cmpMoney, formatINR, subMoney } from "@/lib/money";
import type { Actor } from "@/lib/permissions/definitions";
import { dateString, optionalText, text, toDbDate, uuid } from "@/lib/validations/common";
import { dec2, parseInput, projectRequiredScoped, requirePermission } from "@/modules/commercial/core";
import { moneyField, optMoney } from "@/modules/commercial/pricing";
import { storeEvidenceTx } from "@/modules/documents/attachments";
import { applyInvoiceSettlement, lockInvoice, outstandingOf } from "@/modules/payables/settlement";
import { financialYearOf, type InvoiceRecordDocument } from "./invoice-record";
import { shortageCredit, soBillingPosition } from "./so-running-bill";

/**
 * Client credit notes made outside WATCON are RECORDED here (2026-12-02) — WATCON never creates an official one.
 *
 *   - the credit note number, date, amounts and the original document are entered as issued (document mandatory);
 *   - it is set against one invoice record of the order; the amount cannot exceed what is still outstanding on it,
 *     and the invoice's outstanding balance drops at once;
 *   - for the shortage / return of a FINAL running bill, the notes recorded against that bill can never add up to
 *     more than the credit still required (no duplicate credit adjustment);
 *   - the same credit note number cannot be recorded twice in a financial year (live notes);
 *   - repeated submit (idempotency key) records one note; cancelling an applied note is Super Admin only
 *     (`noteAction`), which restores the invoice balance and the credit still required.
 */

const schema = z.object({
  invoiceId: uuid,
  /** Final running bill whose shortage / return this credit note settles (optional). */
  raBillId: uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  creditNoteNumber: text("Credit note number", 60),
  noteDate: dateString,
  taxable: moneyField.refine((v) => Number(v) > 0, "Must be greater than zero."),
  taxAmount: optMoney,
  reason: optionalText("Reason", 500),
  idempotencyKey: z.string().trim().min(8).max(100),
});

/** Credit still required for a final running bill: shortage / return (live) less credit notes already recorded. */
export async function creditRequirement(client: Tx | typeof db, raBillId: string) {
  const bill = await client.raBill.findUnique({ where: { id: raBillId }, select: { id: true, number: true, raNumber: true, soId: true, isFinal: true, status: true, shortageCredit: true } });
  if (!bill || !bill.soId || !bill.isFinal || bill.status === "CANCELLED") return null;
  const live = shortageCredit((await soBillingPosition(client, bill.soId)).lines);
  const stored = dec2(bill.shortageCredit);
  const required = cmpMoney(live.amount, "0") > 0 ? live.amount : stored;
  const notes = await client.adjustmentNote.findMany({ where: { raBillId, status: { not: "CANCELLED" } }, orderBy: { noteDate: "asc" }, select: { id: true, number: true, partyNoteRef: true, noteDate: true, total: true, status: true, clientInvoice: { select: { id: true, number: true } } } });
  const recorded = addMoney("0", ...notes.filter((n) => n.status === "APPROVED").map((n) => dec2(n.total)));
  const remaining = cmpMoney(subMoney(required, recorded), "0") > 0 ? subMoney(required, recorded) : "0.00";
  return { billId: bill.id, billNumber: bill.number, raNumber: bill.raNumber, soId: bill.soId, required, recorded, remaining, note: live.note, notes: notes.map((n) => ({ id: n.id, number: n.number, reference: n.partyNoteRef, date: n.noteDate.toISOString(), total: dec2(n.total), status: n.status, invoice: n.clientInvoice })) };
}

export async function recordClientCreditNote(actor: Actor, input: unknown, document: InvoiceRecordDocument | null | undefined) {
  requirePermission(actor, "invoice.manage", "You do not have permission to record credit notes.");
  const data = parseInput(schema, input);
  const existing = await db.adjustmentNote.findFirst({ where: { organizationId: actor.organizationId, partyRole: "CLIENT", reason: { contains: `[${data.idempotencyKey}]` } }, select: { id: true, number: true } });
  if (existing) return { id: existing.id, number: existing.number };
  if (!document?.bytes?.length) throw new ValidationError("Upload the original credit note (PDF or photo) before saving.", { document: "Credit note document required." });
  const fy = financialYearOf(data.noteDate);
  const taxAmount = data.taxAmount;
  const total = addMoney(data.taxable, taxAmount);
  const ref = data.creditNoteNumber.replace(/\s+/g, " ").trim();
  try {
    return await db.$transaction(
      async (tx) => {
        const visible = await tx.clientInvoice.findFirst({ where: { AND: [{ id: data.invoiceId }, projectRequiredScoped(actor) as Prisma.ClientInvoiceWhereInput] }, select: { id: true } });
        if (!visible) throw new NotFoundError("Invoice");
        const inv = await lockInvoice(tx, data.invoiceId);
        if (inv.kind !== "TAX_INVOICE" || !["ISSUED", "PARTIALLY_PAID"].includes(inv.status)) throw new ValidationError(`Invoice ${inv.number} is not open (settled or cancelled), so a credit note cannot be recorded against it.`, { invoiceId: "Not open." });
        const room = outstandingOf(dec2(inv.netReceivable), dec2(inv.receivedAmount), dec2(inv.adjustedAmount));
        if (cmpMoney(total, room) > 0) throw new ValidationError(`The credit note (${formatINR(total)}) is more than the ${formatINR(room)} still outstanding on invoice ${inv.number}.`, { taxable: "More than outstanding." });
        const dupe = await tx.adjustmentNote.findFirst({ where: { organizationId: actor.organizationId, partyRole: "CLIENT", financialYear: fy, partyNoteRef: { equals: ref, mode: "insensitive" }, status: { not: "CANCELLED" } }, select: { number: true } });
        if (dupe) throw new ConflictError(`Credit note ${ref} (FY ${fy}) is already recorded.`, { creditNoteNumber: "Already recorded." });
        let raBillId: string | null = null;
        let label = "";
        if (data.raBillId) {
          await tx.$queryRaw`SELECT id FROM ra_bills WHERE id = ${data.raBillId}::uuid FOR UPDATE`;
          const req = await creditRequirement(tx, data.raBillId);
          if (!req) throw new ValidationError("That running bill is not a live final bill.", { raBillId: "Not a final bill." });
          if (req.soId !== inv.soId) throw new ValidationError("The invoice and the running bill belong to different sales orders.", { raBillId: "Other order." });
          if (cmpMoney(total, req.remaining) > 0) throw new ValidationError(`Only ${formatINR(req.remaining)} of credit is still required for ${req.billNumber} (required ${formatINR(req.required)}, already recorded ${formatINR(req.recorded)}). This would adjust the shortage twice.`, { taxable: `Max ${req.remaining}.` });
          raBillId = req.billId;
          label = ` for the shortage on RA-${req.raNumber} ${req.billNumber}`;
        }
        const date = toDbDate(data.noteDate)!;
        const number = await nextDocNumber(tx, actor.organizationId, "CN", date);
        const rate = cmpMoney(data.taxable, "0") > 0 ? Math.round((Number(taxAmount) / Number(data.taxable)) * 10000) / 100 : 0;
        const note = await tx.adjustmentNote.create({
          data: {
            organizationId: actor.organizationId,
            number,
            noteType: "CREDIT",
            partyRole: "CLIENT",
            partyId: inv.partyId,
            projectId: inv.projectId,
            clientInvoiceId: inv.id,
            raBillId,
            financialYear: fy,
            noteDate: date,
            partyNoteRef: ref,
            reason: `${(data.reason ?? "Credit note recorded from the accounting software").slice(0, 440)} [${data.idempotencyKey}]`,
            taxMode: inv.taxMode,
            taxable: data.taxable,
            gstRate: Math.min(100, rate).toFixed(2),
            taxAmount,
            total,
            status: "APPROVED",
            createdById: actor.id,
            approvedById: actor.id,
            approvedAt: new Date(),
          },
          select: { id: true, number: true },
        });
        await applyInvoiceSettlement(tx, inv.id, { adjusted: total });
        await storeEvidenceTx(tx, actor, { entityType: "adjustment_note", entityId: note.id, projectId: inv.projectId, label: `credit note ${ref}`, category: "CREDIT_NOTE_FILE", description: `Original credit note ${ref} (FY ${fy})`, fileName: document.fileName, bytes: document.bytes });
        await writeAudit({ organizationId: actor.organizationId, actorId: actor.id, action: "note.recorded", entityType: "adjustment_note", entityId: note.id, projectId: inv.projectId, summary: `Recorded credit note ${ref} (FY ${fy}) of ${formatINR(total)} against invoice ${inv.number}${label}` }, tx);
        return note;
      },
      { timeout: 20000 },
    );
  } catch (e) {
    if (isUniqueViolation(e) || (e as { code?: string })?.code === "23505") throw new ConflictError(`Credit note ${ref} (FY ${fy}) is already recorded.`, { creditNoteNumber: "Already recorded." });
    throw e;
  }
}

/** Open invoices of an order a credit note can be set against, plus the credit still required for its final bill. */
export async function creditNoteContext(actor: Actor, opts: { soId?: string | null; invoiceId?: string | null }) {
  requirePermission(actor, "invoice.view");
  let soId = opts.soId ?? null;
  if (!soId && opts.invoiceId) soId = (await db.clientInvoice.findFirst({ where: { AND: [{ id: opts.invoiceId }, projectRequiredScoped(actor) as Prisma.ClientInvoiceWhereInput] }, select: { soId: true } }))?.soId ?? null;
  if (!soId) return { invoices: [], finalBill: null };
  const [invoices, finals] = await Promise.all([
    db.clientInvoice.findMany({ where: { AND: [{ soId, kind: "TAX_INVOICE", status: { in: ["ISSUED", "PARTIALLY_PAID"] } }, projectRequiredScoped(actor) as Prisma.ClientInvoiceWhereInput] }, orderBy: [{ invoiceDate: "asc" }], select: { id: true, number: true, netReceivable: true, receivedAmount: true, adjustedAmount: true } }),
    db.raBill.findMany({ where: { soId, isFinal: true, status: { not: "CANCELLED" } }, select: { id: true } }),
  ]);
  const finalBill = finals[0] ? await creditRequirement(db, finals[0].id) : null;
  return { invoices: invoices.map((i) => ({ id: i.id, number: i.number, outstanding: outstandingOf(dec2(i.netReceivable), dec2(i.receivedAmount), dec2(i.adjustedAmount)) })).filter((i) => cmpMoney(i.outstanding, "0") > 0), finalBill };
}
