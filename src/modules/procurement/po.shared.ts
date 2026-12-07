import { z } from "zod";
import Decimal from "decimal.js";
import { addMoney, cmpMoney, divRound, fmtMoney, money, qtyUnits, subMoney, subQty } from "@/lib/money";
import { dateString, optionalText, uuid } from "@/lib/validations/common";
import { gstRateField, optMoney, optPct, optionalProjectIdField, qtyField, rateField } from "@/modules/commercial/pricing";

const dec2 = (d: Decimal | null | undefined) => (d ? d.toFixed(2) : "0.00");
const dec3 = (d: Decimal | null | undefined) => (d ? d.toFixed(3).replace(/\.?0+$/, "") || "0" : "0");


const optDate = z.union([dateString, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));
const optId = uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null));

const poLineSchema = z.object({
  id: optId,
  itemBrandId: uuid,
  description: optionalText("Description", 300),
  quantity: qtyField,
  rate: rateField,
  discountPct: optPct,
  gstRate: gstRateField,
  prLineId: optId,
  quotationLineId: optId,
  /** Planning requirement this line is allocated to (project or general inventory). */
  requirementId: optId,
});

export const poSchema = z.object({
  projectId: optionalProjectIdField,
  partyId: uuid,
  deliveryLocationId: optId,
  deliveryAddress: optionalText("Delivery address", 500),
  orderDate: dateString,
  expectedDate: optDate,
  paymentTerms: optionalText("Payment terms", 500),
  advanceAmount: optMoney,
  /** Structured supplier terms (from the awarded quotation, or entered on the PO). */
  advancePct: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim())).pipe(z.union([z.null(), z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Percent.").refine((v) => Number(v) <= 100, "Max 100%.")])),
  creditDays: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number(v))).pipe(z.union([z.null(), z.number().int().min(0).max(365)])),
  warranty: optionalText("Warranty", 300),
  paymentMilestones: z.unknown().optional(),
  terms: optionalText("Terms", 5000),
  internalRemarks: optionalText("Internal remarks", 1000),
  charges: optMoney,
  chargesGstRate: optPct,
  roundToRupee: z.boolean().default(true),
  rfqId: optId,
  prId: optId,
  /** Only for a PO without a project: general warehouse stock (default) or an office purchase. Never charged to a project. */
  purpose: z.union([z.enum(["WAREHOUSE", "OFFICE"]), z.literal(""), z.null()]).optional().transform((v) => (v ? v : null)),
  lines: z.array(poLineSchema).min(1, "Add at least one line.").max(200),
});

const OPEN_FOR_RECEIPT = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"] as const;

export function isOpenForReceipt(status: string, allowUnapproved: boolean) {
  return (OPEN_FOR_RECEIPT as readonly string[]).includes(status) || (allowUnapproved && status === "PENDING_APPROVAL");
}

type FinPo = { status: string; total: Decimal; lines: { quantity: Decimal; acceptedQty: Decimal; total: Decimal }[]; bills: { status: string; total: Decimal; netPayable: Decimal; paidAmount: Decimal; adjustedAmount: Decimal }[]; payments: { amount: Decimal; allocatedAmount: Decimal }[] };

/**
 * Supplier-side position of one purchase order (decimal-safe). The PO is a commitment, not a payable; only
 * finalized supplier bills are liabilities (bills never add stock). Each rupee once: bill payments + the
 * unallocated advance paid against the PO. `payments` = POSTED supplier payments made against this PO.
 */
export function poFinancial(po: FinPo) {
  if (po.status === "CANCELLED" || ["DRAFT", "PENDING_APPROVAL", "REJECTED"].includes(po.status)) return null;
  const max0 = (v: string) => (cmpMoney(v, "0") > 0 ? v : "0.00");
  // Value of `q` units of a line at its total incl. GST (q capped at the ordered quantity).
  const share = (l: FinPo["lines"][number], q: string) => {
    const qty = qtyUnits(dec3(l.quantity));
    if (qty <= BigInt(0)) return "0.00";
    let u = qtyUnits(q);
    if (u > qty) u = qty;
    if (u < BigInt(0)) u = BigInt(0);
    return fmtMoney(divRound(money(dec2(l.total)) * u, qty));
  };
  const receivedValue = addMoney("0", ...po.lines.map((l) => share(l, dec3(l.acceptedQty))));
  const pendingValue = addMoney("0", ...po.lines.map((l) => share(l, subQty(dec3(l.quantity), dec3(l.acceptedQty)))));
  const finalBills = po.bills.filter((b) => ["APPROVED", "PARTIALLY_PAID", "PAID"].includes(b.status));
  const billed = addMoney("0", ...finalBills.map((b) => dec2(b.total)));
  const billPaid = addMoney("0", ...finalBills.map((b) => dec2(b.paidAmount)));
  const billAdjusted = addMoney("0", ...finalBills.map((b) => dec2(b.adjustedAmount)));
  const outstanding = addMoney("0", ...finalBills.map((b) => max0(subMoney(subMoney(dec2(b.netPayable), dec2(b.paidAmount)), dec2(b.adjustedAmount)))));
  const advance = addMoney("0", ...po.payments.map((p) => max0(subMoney(dec2(p.amount), dec2(p.allocatedAmount)))));
  return {
    poValue: dec2(po.total),
    receivedValue,
    pendingValue,
    billed,
    paid: addMoney(billPaid, advance),
    advance,
    outstanding,
    unbilledCommitment: max0(subMoney(dec2(po.total), billed)),
    remainingPayment: max0(subMoney(subMoney(subMoney(dec2(po.total), billPaid), billAdjusted), advance)),
    heldBills: po.bills.filter((b) => b.status === "PENDING_APPROVAL").length,
  };
}

export const poListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  partyId: uuid.optional().catch(undefined),
  pending: z.enum(["1"]).optional().catch(undefined),
  from: dateString.optional().catch(undefined),
  to: dateString.optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});
