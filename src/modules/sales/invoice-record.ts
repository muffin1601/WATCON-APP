import "server-only";
import { z } from "zod";
import { writeAudit } from "@/lib/audit";
import { db, type Prisma, type Tx } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError, isUniqueViolation } from "@/lib/errors";
import { addMoney, cmpMoney, divRound, fmtMoney, formatINR, money, subMoney } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { dateString, optionalText, text, toDbDate, uuid } from "@/lib/validations/common";
import { dec2, parseInput, projectRequiredScoped, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import { moneyField, optMoney } from "@/modules/commercial/pricing";
import { storeEvidenceTx } from "@/modules/documents/attachments";
import { applyClientAdvancesTx } from "@/modules/payables/payments";
import { RA_CERTIFIED, optDate, optId } from "./shared";

/**
 * External invoice register — 2026-12-01.
 *
 * WATCON does not generate official invoices. They are made in your accounting software; WATCON records the actual
 * invoice (its own number, date, amounts and the original PDF / image), links it to the sales order and
 * the running bills / payment milestone it charges for, and tracks payments against it.
 *
 * A recorded invoice is a `client_invoices` row with source = EXTERNAL, status ISSUED from the start
 * (it already exists in your accounting software), so every existing payment path — allocation, several payments per invoice,
 * one payment across invoices, advances, refunds, credit notes — works on it unchanged.
 *
 * Rules
 *   - number: as entered from your accounting software; unique per company + financial year among live records (also against
 *     invoice references verified on legacy WATCON invoices). Never an internal number.
 *   - amounts: entered exactly as on the invoice; total must equal taxable + CGST + SGST + IGST + other
 *     adjustments. WATCON never alters them to match its own figures.
 *   - running bills: the invoice's taxable + tax is allocated to one or more running bills of the same sales
 *     order; Σ live allocations per bill ≤ the bill's value incl. GST (a bill is never charged twice, also
 *     not when it already has a legacy WATCON invoice).
 *   - advance / milestone: allowed before any delivery, but only against a milestone of the order's payment
 *     schedule, within that milestone's amount.
 *   - contract ceiling: all live invoices of the order (+ legacy) ≤ the confirmed order value, so an
 *     advance / milestone invoice and a material invoice can never charge the same value twice.
 *   - discrepancy (amount ≠ the WATCON amounts it is linked to) is shown, never adjusted away, and needs
 *     a reconciliation note by a user allowed to reconcile (invoice.approve).
 *   - the original document is mandatory, stored in the same transaction.
 *   - cancel / correction of a finalized record: Super Admin only, with a reason.
 */

export const INVOICE_BASES = ["RUNNING_BILL", "ADVANCE", "MILESTONE", "OTHER"] as const;
export type InvoiceBasis = (typeof INVOICE_BASES)[number];
export const BASIS_LABELS: Record<InvoiceBasis, string> = { RUNNING_BILL: "Running bill(s)", ADVANCE: "Advance (payment schedule)", MILESTONE: "Payment milestone", OTHER: "Other (needs reconciliation)" };

const SO_LIVE = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"] as const;
const RA_INVOICEABLE_OUT = ["DRAFT", "INTERNAL_REVIEW", "CANCELLED"] as const;
const max0 = (v: string) => (cmpMoney(v, "0") > 0 ? v : "0.00");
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
const invoiceNo = text("Invoice number", 60).regex(/^[A-Za-z0-9][A-Za-z0-9/\-_. ]*$/, "Use the invoice number exactly as printed in your accounting software (letters, digits, / - _ .).");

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
  /** Set any advance the client already paid against this invoice straight away (reversible allocations). */
  applyAdvance: z.boolean().default(true),
  idempotencyKey: z.string().trim().min(8).max(100),
});
export type InvoiceRecordInput = z.input<typeof invoiceRecordSchema>;
export type InvoiceRecordDocument = { fileName: string; bytes: Uint8Array };

// ─────────────────────────── Positions ───────────────────────────

type RaRow = { id: string; number: string; raNumber: number; status: string; soId: string | null; claimedAmount: Prisma.Decimal; certifiedAmount: Prisma.Decimal; gstAmount: Prisma.Decimal; netPayable: Prisma.Decimal };
/** Value of a running bill as a payment claim, incl. GST (certified once certified, else claimed). Deductions are payment-side. */
export const raValue = (r: Pick<RaRow, "status" | "claimedAmount" | "certifiedAmount" | "gstAmount">) => addMoney((RA_CERTIFIED as readonly string[]).includes(r.status) ? dec2(r.certifiedAmount) : dec2(r.claimedAmount), dec2(r.gstAmount));

/**
 * How much of each running bill is already covered by invoices: live allocations + a live legacy WATCON
 * invoice raised from the bill (its total). Also lists the invoice records per bill.
 */
export async function raInvoicedPositions(client: Tx | typeof db, raBillIds: string[]) {
  const out = new Map<string, { recorded: string; legacy: string; legacyNumber: string | null; invoices: { id: string; number: string; amount: string }[] }>();
  if (!raBillIds.length) return out;
  const [allocs, legacy] = await Promise.all([
    client.invoiceRaAllocation.findMany({ where: { raBillId: { in: raBillIds }, reversedAt: null, invoice: { status: { not: "CANCELLED" } } }, select: { raBillId: true, amount: true, invoice: { select: { id: true, number: true } } } }),
    client.clientInvoice.findMany({ where: { raBillId: { in: raBillIds }, status: { not: "CANCELLED" } }, select: { raBillId: true, number: true, total: true, status: true } }),
  ]);
  const get = (id: string) => out.get(id) ?? out.set(id, { recorded: "0.00", legacy: "0.00", legacyNumber: null, invoices: [] }).get(id)!;
  for (const a of allocs) {
    const r = get(a.raBillId);
    r.recorded = addMoney(r.recorded, dec2(a.amount));
    r.invoices.push({ id: a.invoice.id, number: a.invoice.number, amount: dec2(a.amount) });
  }
  // A legacy draft is not an invoice, but it still reserves the bill so it cannot be invoiced twice.
  for (const l of legacy) {
    const r = get(l.raBillId!);
    r.legacy = dec2(l.total);
    r.legacyNumber = l.number;
  }
  return out;
}

/** Running bills of a sales order with value / invoiced / still to invoice (incl. GST). */
export async function soRaInvoicing(client: Tx | typeof db, soId: string) {
  const ras = await client.raBill.findMany({ where: { soId, status: { notIn: [...RA_INVOICEABLE_OUT] } }, orderBy: { raNumber: "asc" }, select: { id: true, number: true, raNumber: true, status: true, soId: true, billDate: true, claimedAmount: true, certifiedAmount: true, gstAmount: true, netPayable: true, isFinal: true } });
  const pos = await raInvoicedPositions(client, ras.map((r) => r.id));
  return ras.map((r) => {
    const p = pos.get(r.id);
    const value = raValue(r);
    const invoiced = p ? addMoney(p.recorded, p.legacy) : "0.00";
    return { id: r.id, number: r.number, raNumber: r.raNumber, status: r.status, billDate: r.billDate.toISOString(), isFinal: r.isFinal, value, netPayable: dec2(r.netPayable), invoiced, remaining: p?.legacyNumber ? "0.00" : max0(subMoney(value, invoiced)), legacyInvoice: p?.legacyNumber ?? null, recordedInvoices: p?.invoices ?? [] };
  });
}

/** Live (not draft / cancelled) tax invoices of a sales order, + legacy: the amount already charged to the client. */
async function soInvoicedTotal(client: Tx | typeof db, soId: string, excludeInvoiceId?: string) {
  const agg = await client.clientInvoice.aggregate({ where: { soId, kind: "TAX_INVOICE", status: { notIn: ["DRAFT", "CANCELLED"] }, ...(excludeInvoiceId ? { id: { not: excludeInvoiceId } } : {}) }, _sum: { total: true } });
  return dec2(agg._sum.total);
}

async function milestoneInvoiced(client: Tx | typeof db, milestoneId: string) {
  const agg = await client.clientInvoice.aggregate({ where: { milestoneId, kind: "TAX_INVOICE", status: { notIn: ["DRAFT", "CANCELLED"] } }, _sum: { total: true } });
  return dec2(agg._sum.total);
}

/** Refuses an invoice number already recorded for the company in that financial year (records + verified legacy references). */
async function assertNumberFree(tx: Tx, organizationId: string, number: string, fy: string, excludeInvoiceId?: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`recorded:${organizationId}:${fy}:${number.toUpperCase()}`}))`;
  const clash = await tx.clientInvoice.findFirst({
    where: {
      organizationId,
      status: { not: "CANCELLED" },
      ...(excludeInvoiceId ? { id: { not: excludeInvoiceId } } : {}),
      OR: [
        { source: "EXTERNAL", financialYear: fy, number: { equals: number, mode: "insensitive" } },
        { externalRefYear: fy, externalRef: { equals: number, mode: "insensitive" } },
      ],
    },
    select: { id: true, number: true, source: true, project: { select: { code: true } } },
  });
  if (clash) throw new ConflictError(`Invoice ${number} (FY ${fy}) is already recorded${clash.source === "WATCON" ? ` as the invoice reference of legacy invoice ${clash.number}` : ""} on ${clash.project.code}. A invoice number can be recorded only once per financial year.`, { invoiceNumber: "Already recorded." });
}

async function dueFrom(tx: Tx, partyId: string, invoiceDate: string, dueDate: string | null) {
  if (dueDate) return toDbDate(dueDate);
  const p = await tx.party.findUniqueOrThrow({ where: { id: partyId }, select: { paymentTermsDays: true } });
  if (p.paymentTermsDays === null) return null;
  const d = toDbDate(invoiceDate)!;
  d.setUTCDate(d.getUTCDate() + p.paymentTermsDays);
  return d;
}

// ─────────────────────────── Record ───────────────────────────

/**
 * Records an invoice made in your accounting software. The original invoice PDF / image is mandatory and stored in the same
 * transaction. A repeated submit (same idempotency key) returns the first record.
 */
export async function recordInvoiceRecord(actor: Actor, input: unknown, document: InvoiceRecordDocument | null | undefined) {
  requirePermission(actor, "invoice.manage", "You do not have permission to record invoice records.");
  const data = parseInput(invoiceRecordSchema, input);
  const existing = await db.clientInvoice.findUnique({ where: { organizationId_idempotencyKey: { organizationId: actor.organizationId, idempotencyKey: data.idempotencyKey } }, select: { id: true, number: true } });
  if (existing) return { id: existing.id, number: existing.number, advance: null, discrepancy: "0.00" };
  if (!document?.bytes?.length) throw new ValidationError("Upload the original invoice (PDF or photo) before saving.", { document: "Invoice document required." });

  const fy = financialYearOf(data.invoiceDate);
  if (data.financialYear && data.financialYear !== fy) throw new ValidationError(`An invoice dated ${data.invoiceDate} belongs to financial year ${fy}, not ${data.financialYear}.`, { financialYear: `Should be ${fy}.` });
  const taxes = addMoney(data.cgst, data.sgst, data.igst);
  const gross = addMoney(data.taxable, taxes);
  const expected = addMoney(gross, data.otherAdjustments);
  if (cmpMoney(expected, data.total) !== 0) throw new ValidationError(`Taxable + CGST + SGST + IGST + other adjustments = ${formatINR(expected)}, but the total entered is ${formatINR(data.total)}. Enter every amount exactly as on the invoice (round off / TCS / advance adjusted go in “Other adjustments”).`, { total: `Components add up to ${expected}.` });
  if (cmpMoney(data.total, "0") <= 0) throw new ValidationError("The invoice total must be more than zero.", { total: "Must be greater than zero." });
  if (cmpMoney(data.igst, "0") > 0 && cmpMoney(addMoney(data.cgst, data.sgst), "0") > 0) throw new ValidationError("An invoice has either CGST + SGST (same state) or IGST (other state), not both.", { igst: "Check the tax." });
  if (data.basis === "RUNNING_BILL" && !data.raAllocations.length) throw new ValidationError("Choose the running bill(s) this invoice is for.", { raAllocations: "Select at least one running bill." });
  if (data.basis !== "RUNNING_BILL" && data.raAllocations.length) throw new ValidationError("Running bills can only be linked to a running-bill invoice.", { basis: "Choose “Running bill(s)”." });
  if ((data.basis === "ADVANCE" || data.basis === "MILESTONE") && !data.milestoneId) throw new ValidationError("Choose the payment milestone of the sales order this invoice bills.", { milestoneId: "Required for advance / milestone invoices." });
  if (new Set(data.raAllocations.map((a) => a.raBillId)).size !== data.raAllocations.length) throw new ValidationError("A running bill is listed twice.", { raAllocations: "Duplicate running bill." });

  try {
    return await db.$transaction(
      async (tx) => {
        const so = await tx.salesOrder.findFirst({ where: { AND: [{ id: data.soId }, projectRequiredScoped(actor) as Prisma.SalesOrderWhereInput] }, select: { id: true, number: true, status: true, projectId: true, partyId: true, clientPoId: true, total: true, project: { select: { code: true, status: true } }, party: { select: { name: true, stateCode: true } } } });
        if (!so) throw new NotFoundError("Sales order");
        if (!(SO_LIVE as readonly string[]).includes(so.status)) throw new ValidationError(`${so.number} is not a confirmed sales order. Invoice records are recorded against confirmed orders only.`, { soId: "Not confirmed." });
        // Serialise everything that charges this order (running bills use the same lock).
        await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${so.id}::uuid FOR UPDATE`;
        const number = data.invoiceNumber.replace(/\s+/g, " ").trim();
        await assertNumberFree(tx, actor.organizationId, number, fy);

        // Contract ceiling: + legacy invoices of the order never exceed the confirmed order value.
        const already = await soInvoicedTotal(tx, so.id);
        const left = max0(subMoney(dec2(so.total), already));
        if (cmpMoney(data.total, left) > 0) throw new ValidationError(`${so.number} is ${formatINR(dec2(so.total))}; ${formatINR(already)} is already invoiced, so only ${formatINR(left)} can still be invoiced. If the invoice adjusts an earlier advance, enter that as a negative “other adjustment”; if the order value changed, amend the sales order first.`, { total: `Max ${left}.` });

        let milestoneId: string | null = null;
        let discrepancy = "0.00";
        let linkedLabel = "";
        if (data.basis === "ADVANCE" || data.basis === "MILESTONE") {
          const m = await tx.paymentMilestone.findFirst({ where: { id: data.milestoneId!, soId: so.id }, select: { id: true, label: true, amount: true, trigger: true } });
          if (!m) throw new ValidationError(`That milestone is not on ${so.number}'s payment schedule.`, { milestoneId: "Not on this order." });
          if (data.basis === "ADVANCE" && !["ADVANCE", "ON_ORDER"].includes(m.trigger)) throw new ValidationError(`“${m.label}” is not an advance milestone. Choose “Payment milestone” as the basis, or pick the advance milestone.`, { milestoneId: "Not an advance." });
          const used = await milestoneInvoiced(tx, m.id);
          const mLeft = max0(subMoney(dec2(m.amount), used));
          if (cmpMoney(data.total, mLeft) > 0) throw new ValidationError(`“${m.label}” is ${formatINR(dec2(m.amount))} on the payment schedule; ${formatINR(used)} is already invoiced, so at most ${formatINR(mLeft)} can be invoiced against it.`, { total: `Max ${mLeft} for this milestone.` });
          milestoneId = m.id;
          linkedLabel = ` for milestone “${m.label}”`;
        }

        const allocRows: { raBillId: string; amount: string; label: string }[] = [];
        if (data.basis === "RUNNING_BILL") {
          const ids = data.raAllocations.map((a) => a.raBillId);
          // Lock the bills (fixed order) so two records can never cover the same bill amount.
          await tx.$queryRaw`SELECT id FROM ra_bills WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
          const ras = await tx.raBill.findMany({ where: { id: { in: ids }, organizationId: actor.organizationId }, select: { id: true, number: true, raNumber: true, status: true, soId: true, claimedAmount: true, certifiedAmount: true, gstAmount: true, netPayable: true } });
          const pos = await raInvoicedPositions(tx, ids);
          for (const [i, a] of data.raAllocations.entries()) {
            const r = ras.find((x) => x.id === a.raBillId);
            if (!r || r.soId !== so.id) throw new ValidationError(`A running bill does not belong to ${so.number}.`, { [`raAllocations.${i}.raBillId`]: "Other order." });
            if ((RA_INVOICEABLE_OUT as readonly string[]).includes(r.status)) throw new ValidationError(`${r.number} (RA-${r.raNumber}) is ${r.status === "CANCELLED" ? "cancelled" : "not submitted to the client yet"}.`, { [`raAllocations.${i}.raBillId`]: "Not invoiceable." });
            const p = pos.get(r.id);
            if (p?.legacyNumber) throw new ValidationError(`${r.number} (RA-${r.raNumber}) already has WATCON invoice ${p.legacyNumber}. Link that legacy invoice to its invoice number instead of recording it again.`, { [`raAllocations.${i}.raBillId`]: "Already invoiced (legacy)." });
            const value = raValue(r);
            const rLeft = max0(subMoney(value, p?.recorded ?? "0"));
            if (cmpMoney(a.amount, rLeft) > 0) throw new ValidationError(`${r.number} (RA-${r.raNumber}) is ${formatINR(value)} incl. GST and ${formatINR(p?.recorded ?? "0")} of it is already on invoice records — only ${formatINR(rLeft)} can still be allocated.`, { [`raAllocations.${i}.amount`]: `Max ${rLeft}.` });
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

        const inv = await tx.clientInvoice.create({
          data: {
            organizationId: actor.organizationId,
            number,
            source: "EXTERNAL",
            kind: "TAX_INVOICE",
            status: "ISSUED",
            financialYear: fy,
            externalBasis: data.basis,
            projectId: so.projectId,
            partyId: so.partyId,
            clientPoId: so.clientPoId,
            soId: so.id,
            milestoneId,
            invoiceDate: toDbDate(data.invoiceDate)!,
            dueDate: await dueFrom(tx, so.partyId, data.invoiceDate, data.dueDate),
            placeOfSupply: so.party.stateCode,
            taxMode: cmpMoney(data.igst, "0") > 0 ? "INTER" : "INTRA",
            taxable: data.taxable,
            cgst: data.cgst,
            sgst: data.sgst,
            igst: data.igst,
            otherAdjustments: data.otherAdjustments,
            total: data.total,
            netReceivable: data.total,
            discrepancyAmount: discrepancy,
            reconciliationNote: reconciled ? data.reconciliationNote : null,
            reconciledById: reconciled ? actor.id : null,
            reconciledAt: reconciled ? new Date() : null,
            notes: data.remarks,
            idempotencyKey: data.idempotencyKey,
            createdById: actor.id,
            issuedById: actor.id,
            issuedAt: new Date(),
            raAllocations: { create: allocRows.map((a) => ({ organizationId: actor.organizationId, raBillId: a.raBillId, amount: a.amount, createdById: actor.id })) },
          },
          select: { id: true, number: true },
        });
        await storeEvidenceTx(tx, actor, { entityType: "client_invoice", entityId: inv.id, projectId: so.projectId, label: `Invoice ${number}`, category: "INVOICE_RECORD_FILE", description: `Original invoice ${number} (FY ${fy})`, fileName: document.fileName, bytes: document.bytes });
        await writeAudit({ organizationId: actor.organizationId, actorId: actor.id, action: "invoice.record_created", entityType: "client_invoice", entityId: inv.id, projectId: so.projectId, summary: `Recorded invoice ${number} (FY ${fy}) on ${so.number}${linkedLabel} – ${formatINR(data.total)}${reconciled ? `; differs by ${formatINR(discrepancy)}: ${data.reconciliationNote}` : ""}` }, tx);
        const advance = data.applyAdvance ? await applyClientAdvancesTx(tx, actor, inv.id) : null;
        return { id: inv.id, number: inv.number, advance, discrepancy };
      },
      { timeout: 20000 },
    );
  } catch (e) {
    if (isUniqueViolation(e)) throw new ConflictError(`Invoice ${data.invoiceNumber} (FY ${fy}) is already recorded.`, { invoiceNumber: "Already recorded." });
    throw e;
  }
}

/**
 * Cancels a recorded invoice (e.g. entered against the wrong order, or cancelled in your accounting software). Super Admin
 * only, with a reason. Payments must be un-allocated first; running-bill allocations are reversed, so the bill
 * amount is free again and the invoice number may be recorded again correctly.
 */
export async function cancelInvoiceRecord(actor: Actor, id: string, version: number, reason: string | null | undefined) {
  requireSuperAdmin(actor, "cancel or correct a recorded invoice");
  if (!reason?.trim()) throw new ValidationError("Give a reason for cancelling.", { note: "Reason required." });
  const inv = await db.clientInvoice.findFirst({ where: { AND: [{ id, source: "EXTERNAL" }, projectRequiredScoped(actor) as Prisma.ClientInvoiceWhereInput] }, select: { id: true, number: true, financialYear: true, projectId: true, version: true, status: true } });
  if (!inv) throw new NotFoundError("Invoice");
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM client_invoices WHERE id = ${id}::uuid FOR UPDATE`;
    const fresh = await tx.clientInvoice.findUniqueOrThrow({ where: { id } });
    if (fresh.version !== version) throw new ConflictError("This invoice was changed by someone else. Reload and try again.");
    if (fresh.status === "CANCELLED") throw new ValidationError("This invoice record is already cancelled.");
    if ((await tx.paymentAllocation.count({ where: { clientInvoiceId: id, reversedAt: null } })) || cmpMoney(dec2(fresh.receivedAmount), "0") > 0) throw new ValidationError("Payments are allocated to this invoice. Reverse those allocations first (the money stays as the client's advance).");
    if (await tx.adjustmentNote.count({ where: { clientInvoiceId: id, status: "APPROVED" } })) throw new ValidationError("Credit / debit notes are applied to this invoice. Cancel them first.");
    await tx.invoiceRaAllocation.updateMany({ where: { invoiceId: id, reversedAt: null }, data: { reversedAt: new Date() } });
    await tx.clientInvoice.update({ where: { id }, data: { status: "CANCELLED", statusNote: reason.trim(), version: { increment: 1 } } });
    await writeAudit({ organizationId: actor.organizationId, actorId: actor.id, action: "invoice.record_cancelled", entityType: "client_invoice", entityId: id, projectId: inv.projectId, summary: `Cancelled invoice record ${inv.number} (FY ${inv.financialYear}) – ${reason.trim()}` }, tx);
  });
}

// ─────────────────────────── Legacy WATCON invoices ───────────────────────────

const linkSchema = z.object({
  invoiceNumber: invoiceNo,
  invoiceDate: dateString,
  recordTotal: moneyField,
  note: optionalText("Note", 1000),
});

/**
 * Attaches the verified invoice to a legacy WATCON invoice (historical record). The legacy record keeps
 * its number, amounts, payments and allocations; only the invoice reference, year, invoice total and the original
 * document are added. A different invoice total is shown as a discrepancy and needs a note. Never converts it.
 */
export async function linkLegacyInvoiceToRecord(actor: Actor, invoiceId: string, input: unknown, document: InvoiceRecordDocument | null | undefined) {
  requirePermission(actor, "invoice.approve", "You do not have permission to verify invoices against the original invoice.");
  const data = parseInput(linkSchema, input);
  if (!document?.bytes?.length) throw new ValidationError("Upload the invoice (PDF or photo) as proof of the verification.", { document: "Invoice document required." });
  const inv = await db.clientInvoice.findFirst({ where: { AND: [{ id: invoiceId }, projectRequiredScoped(actor) as Prisma.ClientInvoiceWhereInput] }, select: { id: true, number: true, source: true, status: true, kind: true, total: true, projectId: true, externalRef: true } });
  if (!inv) throw new NotFoundError("Invoice");
  if (inv.source !== "WATCON") throw new ValidationError("This is already an invoice record.");
  if (inv.kind !== "TAX_INVOICE" || ["DRAFT", "CANCELLED"].includes(inv.status)) throw new ValidationError("Only an issued legacy tax invoice can be linked to an invoice.");
  if (inv.externalRef) requireSuperAdmin(actor, "change a verified invoice reference");
  const fy = financialYearOf(data.invoiceDate);
  const diff = subMoney(data.recordTotal, dec2(inv.total));
  if (cmpMoney(diff, "0") !== 0 && !data.note) throw new ValidationError(`The original invoice shows ${formatINR(data.recordTotal)} but the legacy invoice is ${formatINR(dec2(inv.total))} (difference ${formatINR(diff)}). Explain it in the note — neither record is changed.`, { note: "Explain the difference." });
  const number = data.invoiceNumber.replace(/\s+/g, " ").trim();
  try {
    await db.$transaction(async (tx) => {
      await assertNumberFree(tx, actor.organizationId, number, fy, inv.id);
      await tx.clientInvoice.update({ where: { id: inv.id }, data: { externalRef: number, externalRefYear: fy, externalTotal: data.recordTotal, discrepancyAmount: diff, reconciliationNote: data.note, reconciledById: cmpMoney(diff, "0") !== 0 ? actor.id : null, reconciledAt: cmpMoney(diff, "0") !== 0 ? new Date() : null, externalLinkedById: actor.id, externalLinkedAt: new Date(), version: { increment: 1 } } });
      await storeEvidenceTx(tx, actor, { entityType: "client_invoice", entityId: inv.id, projectId: inv.projectId, label: `legacy invoice ${inv.number}`, category: "INVOICE_RECORD_FILE", description: `Invoice ${number} (FY ${fy}) verified for ${inv.number}`, fileName: document.fileName, bytes: document.bytes });
      await writeAudit({ organizationId: actor.organizationId, actorId: actor.id, action: "invoice.record_linked", entityType: "client_invoice", entityId: inv.id, projectId: inv.projectId, summary: `Verified legacy invoice ${inv.number} as invoice ${number} (FY ${fy}, invoice total ${formatINR(data.recordTotal)}${cmpMoney(diff, "0") !== 0 ? `, difference ${formatINR(diff)}: ${data.note}` : ""})${inv.externalRef ? ` — was ${inv.externalRef}` : ""}` }, tx);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new ConflictError(`Invoice ${number} (FY ${fy}) is already recorded.`, { invoiceNumber: "Already recorded." });
    throw e;
  }
}

/**
 * Read-only compatibility report on legacy (WATCON-generated) invoices — never changes data.
 *   unverified   issued legacy tax invoices with no verified invoice reference
 *   drafts       legacy drafts (cannot be issued any more; cancel or leave)
 *   proformas    legacy proformas with receipts (advance requests, not tax invoices)
 *   ambiguous    running bills that carry BOTH a legacy invoice and allocations, or a legacy invoice whose
 *                invoice total differs — reported for a person to check, never resolved automatically
 */
export async function legacyInvoiceReport(organizationId: string, client: Tx | typeof db = db) {
  const [unverified, drafts, proformas, linkedDiff, doubles] = await Promise.all([
    client.clientInvoice.findMany({ where: { organizationId, source: "WATCON", kind: "TAX_INVOICE", status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] }, externalRef: null }, select: { id: true, number: true, invoiceDate: true, total: true, receivedAmount: true, status: true, project: { select: { code: true } } }, orderBy: { invoiceDate: "asc" } }),
    client.clientInvoice.findMany({ where: { organizationId, source: "WATCON", status: "DRAFT" }, select: { id: true, number: true, total: true, project: { select: { code: true } } } }),
    client.clientInvoice.findMany({ where: { organizationId, source: "WATCON", kind: "PROFORMA", status: { not: "CANCELLED" }, receivedAmount: { gt: 0 } }, select: { id: true, number: true, receivedAmount: true, project: { select: { code: true } } } }),
    client.clientInvoice.findMany({ where: { organizationId, source: "WATCON", externalRef: { not: null }, discrepancyAmount: { not: 0 } }, select: { id: true, number: true, externalRef: true, discrepancyAmount: true } }),
    client.raBill.findMany({ where: { organizationId, invoice: { status: { not: "CANCELLED" } }, recordAllocations: { some: { reversedAt: null, invoice: { status: { not: "CANCELLED" } } } } }, select: { id: true, number: true, invoice: { select: { number: true } } } }),
  ]);
  const row = <T extends { total?: Prisma.Decimal; receivedAmount?: Prisma.Decimal; discrepancyAmount?: Prisma.Decimal }>(r: T) => ({ ...r, ...(r.total ? { total: dec2(r.total) } : {}), ...(r.receivedAmount ? { receivedAmount: dec2(r.receivedAmount) } : {}), ...(r.discrepancyAmount ? { discrepancyAmount: dec2(r.discrepancyAmount) } : {}) });
  return { unverified: unverified.map(row), drafts: drafts.map(row), proformas: proformas.map(row), linkedWithDifference: linkedDiff.map(row), ambiguousRunningBills: doubles.map((d) => ({ id: d.id, number: d.number, legacyInvoice: d.invoice?.number ?? null })) };
}

// ─────────────────────────── Queries ───────────────────────────

/** Form data: confirmed orders of the project and, for the chosen order, its bills, milestones and ceilings. */
export async function invoiceRecordPrefill(actor: Actor, opts: { projectId?: string | null; soId?: string | null }) {
  requirePermission(actor, "invoice.manage", "You do not have permission to record invoice records.");
  const orders = await db.salesOrder.findMany({ where: { AND: [projectRequiredScoped(actor) as Prisma.SalesOrderWhereInput, { status: { in: [...SO_LIVE] } }, opts.projectId ? { projectId: opts.projectId } : {}] }, orderBy: { orderDate: "desc" }, take: 300, select: { id: true, number: true, total: true, project: { select: { id: true, code: true, name: true } }, party: { select: { name: true } } } });
  if (!opts.soId) return { orders: orders.map((o) => ({ id: o.id, number: o.number, total: dec2(o.total), project: o.project, client: o.party.name })), order: null };
  const so = await db.salesOrder.findFirst({ where: { AND: [{ id: opts.soId }, projectRequiredScoped(actor) as Prisma.SalesOrderWhereInput] }, select: { id: true, number: true, status: true, total: true, projectId: true, project: { select: { id: true, code: true, name: true } }, party: { select: { id: true, name: true, stateCode: true, paymentTermsDays: true } }, milestones: { orderBy: { sortOrder: "asc" }, select: { id: true, label: true, amount: true, trigger: true } } } });
  if (!so) throw new NotFoundError("Sales order");
  const [ras, invoiced, milestoneUse, advance] = await Promise.all([
    soRaInvoicing(db, so.id),
    soInvoicedTotal(db, so.id),
    Promise.all(so.milestones.map((m) => milestoneInvoiced(db, m.id))),
    db.payment.findMany({ where: { organizationId: actor.organizationId, direction: "IN", status: "POSTED", refundOfId: null, partyId: so.party.id, projectId: so.projectId, OR: [{ soId: so.id }, { soId: null }] }, select: { amount: true, tdsAmount: true, allocatedAmount: true, refundedAmount: true } }),
  ]);
  const advanceHeld = addMoney("0", ...advance.map((p) => max0(subMoney(subMoney(addMoney(dec2(p.amount), dec2(p.tdsAmount)), dec2(p.allocatedAmount)), dec2(p.refundedAmount)))));
  return {
    orders: orders.map((o) => ({ id: o.id, number: o.number, total: dec2(o.total), project: o.project, client: o.party.name })),
    order: {
      id: so.id,
      number: so.number,
      confirmed: (SO_LIVE as readonly string[]).includes(so.status),
      project: so.project,
      client: so.party.name,
      clientState: so.party.stateCode,
      paymentTermsDays: so.party.paymentTermsDays,
      total: dec2(so.total),
      invoiced,
      remaining: max0(subMoney(dec2(so.total), invoiced)),
      advanceHeld,
      runningBills: ras,
      milestones: so.milestones.map((m, i) => ({ id: m.id, label: m.label, trigger: m.trigger, amount: dec2(m.amount), invoiced: milestoneUse[i]!, remaining: max0(subMoney(dec2(m.amount), milestoneUse[i]!)) })),
    },
    canReconcile: can(actor, "invoice.approve"),
  };
}

export const invoiceRecordListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.enum(["ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"]).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  soId: uuid.optional().catch(undefined),
  fy: z.string().regex(/^\d{4}-\d{2}$/).optional().catch(undefined),
  outstanding: z.enum(["1"]).optional().catch(undefined),
  discrepancy: z.enum(["1"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(25).default(25),
});

const outstandingOf = (r: { netReceivable: Prisma.Decimal; receivedAmount: Prisma.Decimal; adjustedAmount: Prisma.Decimal }) => max0(subMoney(subMoney(dec2(r.netReceivable), dec2(r.receivedAmount)), dec2(r.adjustedAmount)));

/** External Invoice Register. */
export async function listInvoiceRecords(actor: Actor, raw: unknown) {
  requirePermission(actor, "invoice.view");
  const q = invoiceRecordListQuerySchema.parse(raw ?? {});
  const base: Prisma.ClientInvoiceWhereInput = { AND: [projectRequiredScoped(actor) as Prisma.ClientInvoiceWhereInput, { source: "EXTERNAL" }, q.projectId ? { projectId: q.projectId } : {}, q.soId ? { soId: q.soId } : {}] };
  const where: Prisma.ClientInvoiceWhereInput = {
    AND: [
      base,
      q.status ? { status: q.status } : {},
      q.fy ? { financialYear: q.fy } : {},
      q.outstanding ? { status: { in: ["ISSUED", "PARTIALLY_PAID"] } } : {},
      q.discrepancy ? { discrepancyAmount: { not: 0 }, status: { not: "CANCELLED" } } : {},
      q.q ? { OR: [{ number: { contains: q.q, mode: "insensitive" } }, { party: { name: { contains: q.q, mode: "insensitive" } } }, { so: { number: { contains: q.q, mode: "insensitive" } } }] } : {},
    ],
  };
  const live = { AND: [base, { status: { not: "CANCELLED" as const } }] };
  const [total, rows, sums, open, legacyUnverified] = await Promise.all([
    db.clientInvoice.count({ where }),
    db.clientInvoice.findMany({ where, orderBy: [{ invoiceDate: "desc" }, { createdAt: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: { project: { select: { id: true, code: true } }, party: { select: { id: true, name: true } }, so: { select: { id: true, number: true } }, raAllocations: { where: { reversedAt: null }, select: { raBill: { select: { id: true, number: true, raNumber: true } } } } } }),
    db.clientInvoice.aggregate({ where: live, _sum: { total: true, receivedAmount: true, adjustedAmount: true }, _count: true }),
    db.clientInvoice.findMany({ where: { AND: [base, { status: { in: ["ISSUED", "PARTIALLY_PAID"] } }] }, select: { netReceivable: true, receivedAmount: true, adjustedAmount: true, dueDate: true } }),
    db.clientInvoice.count({ where: { AND: [projectRequiredScoped(actor) as Prisma.ClientInvoiceWhereInput, { source: "WATCON", kind: "TAX_INVOICE", status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] }, externalRef: null }, q.projectId ? { projectId: q.projectId } : {}] } }),
  ]);
  const today = new Date();
  return {
    total,
    page: q.page,
    pageSize: q.pageSize,
    query: q,
    summary: {
      count: sums._count,
      invoiced: dec2(sums._sum.total),
      received: addMoney(dec2(sums._sum.receivedAmount), dec2(sums._sum.adjustedAmount)),
      outstanding: addMoney("0", ...open.map(outstandingOf)),
      overdue: addMoney("0", ...open.filter((o) => o.dueDate && o.dueDate < today).map(outstandingOf)),
      legacyUnverified,
    },
    rows: rows.map((r) => ({
      id: r.id,
      number: r.number,
      financialYear: r.financialYear,
      basis: r.externalBasis,
      status: r.status,
      invoiceDate: r.invoiceDate.toISOString(),
      dueDate: r.dueDate?.toISOString() ?? null,
      total: dec2(r.total),
      received: addMoney(dec2(r.receivedAmount), dec2(r.adjustedAmount)),
      outstanding: r.status === "CANCELLED" ? "0.00" : outstandingOf(r),
      discrepancy: dec2(r.discrepancyAmount),
      overdue: !!r.dueDate && r.dueDate < today && ["ISSUED", "PARTIALLY_PAID"].includes(r.status),
      project: r.project,
      party: r.party,
      so: r.so,
      runningBills: r.raAllocations.map((a) => a.raBill),
    })),
  };
}

export async function getInvoiceRecord(actor: Actor, id: string) {
  requirePermission(actor, "invoice.view");
  const inv = await db.clientInvoice.findFirst({
    where: { AND: [{ id, source: "EXTERNAL" }, projectRequiredScoped(actor) as Prisma.ClientInvoiceWhereInput] },
    include: {
      project: { select: { id: true, code: true, name: true } },
      party: { select: { id: true, name: true, gstin: true } },
      so: { select: { id: true, number: true, total: true } },
      milestone: { select: { id: true, label: true, amount: true } },
      createdBy: { select: { fullName: true } },
      reconciledBy: { select: { fullName: true } },
      raAllocations: { orderBy: { createdAt: "asc" }, select: { id: true, amount: true, reversedAt: true, raBill: { select: { id: true, number: true, raNumber: true, status: true, claimedAmount: true, certifiedAmount: true, gstAmount: true } } } },
      allocations: { where: { reversedAt: null }, select: { id: true, amount: true, allocatedAt: true, payment: { select: { id: true, number: true, paymentDate: true, mode: true, reference: true } } } },
      adjustmentNotes: { where: { status: { not: "CANCELLED" } }, select: { id: true, number: true, noteType: true, total: true, status: true, partyNoteRef: true } },
    },
  });
  if (!inv) throw new NotFoundError("Invoice");
  const outstanding = inv.status === "CANCELLED" ? "0.00" : outstandingOf(inv);
  const live = inv.status !== "CANCELLED";
  return {
    invoice: {
      id: inv.id,
      number: inv.number,
      financialYear: inv.financialYear,
      basis: inv.externalBasis as InvoiceBasis,
      status: inv.status,
      statusNote: inv.statusNote,
      version: inv.version,
      invoiceDate: inv.invoiceDate.toISOString(),
      dueDate: inv.dueDate?.toISOString() ?? null,
      taxable: dec2(inv.taxable),
      cgst: dec2(inv.cgst),
      sgst: dec2(inv.sgst),
      igst: dec2(inv.igst),
      otherAdjustments: dec2(inv.otherAdjustments),
      total: dec2(inv.total),
      received: dec2(inv.receivedAmount),
      adjusted: dec2(inv.adjustedAmount),
      outstanding,
      overdue: live && !!inv.dueDate && inv.dueDate < new Date() && cmpMoney(outstanding, "0") > 0,
      discrepancy: dec2(inv.discrepancyAmount),
      reconciliationNote: inv.reconciliationNote,
      reconciledBy: inv.reconciledBy?.fullName ?? null,
      reconciledAt: inv.reconciledAt?.toISOString() ?? null,
      remarks: inv.notes,
      recordedBy: inv.createdBy.fullName,
      recordedAt: inv.createdAt.toISOString(),
      project: inv.project,
      party: inv.party,
      so: inv.so ? { ...inv.so, total: dec2(inv.so.total) } : null,
      milestone: inv.milestone ? { ...inv.milestone, amount: dec2(inv.milestone.amount) } : null,
      runningBills: inv.raAllocations.map((a) => ({ id: a.raBill.id, number: a.raBill.number, raNumber: a.raBill.raNumber, status: a.raBill.status, value: raValue(a.raBill), amount: dec2(a.amount), reversed: !!a.reversedAt })),
      payments: inv.allocations.map((a) => ({ id: a.id, amount: dec2(a.amount), allocatedAt: a.allocatedAt.toISOString(), payment: { ...a.payment, paymentDate: a.payment.paymentDate.toISOString() } })),
      notes: inv.adjustmentNotes.map((n) => ({ ...n, total: dec2(n.total) })),
    },
    can: {
      receive: can(actor, "payments.manage") && ["ISSUED", "PARTIALLY_PAID"].includes(inv.status) && cmpMoney(outstanding, "0") > 0,
      cancel: actor.role === "SUPER_ADMIN" && live && inv.allocations.length === 0,
      requestChange: actor.role !== "SUPER_ADMIN" && live && (can(actor, "invoice.manage") || can(actor, "invoice.approve")),
    },
  };
}

/** Running-bill share of an invoice's outstanding (pro rata by allocated amount) — for statements. */
export function shareOf(outstanding: string, allocated: string, gross: string) {
  if (cmpMoney(gross, "0") <= 0) return "0.00";
  return fmtMoney(divRound(money(outstanding) * money(allocated), money(gross)));
}
