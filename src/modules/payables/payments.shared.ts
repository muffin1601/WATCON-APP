import { z } from "zod";
import { dateString, optionalText, uuid } from "@/lib/validations/common";
import { moneyField, optMoney, optionalProjectIdField } from "@/modules/commercial/pricing";

export const PAYMENT_MODES = ["BANK_TRANSFER", "CHEQUE", "UPI", "CASH", "CARD", "OTHER"] as const;
export const PAYMENT_MODE_LABELS: Record<(typeof PAYMENT_MODES)[number], string> = { BANK_TRANSFER: "Bank transfer (NEFT/RTGS/IMPS)", CHEQUE: "Cheque", UPI: "UPI", CASH: "Cash", CARD: "Card", OTHER: "Other" };

const allocationSchema = z.object({ documentId: uuid, amount: moneyField.refine((v) => Number(v) > 0, "Must be greater than zero.") });

export const paymentSchema = z.object({
  direction: z.enum(["OUT", "IN"]),
  partyId: uuid,
  /** Client receipts always have a project; supplier payments for general-stock purchases may not. */
  projectId: optionalProjectIdField,
  /** Supplier payments: the purchase order this is paid against (an advance until bills are settled). */
  poId: uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  /** Client receipts: the sales order this is received against (an advance on that order until set against its invoices). */
  soId: uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
  paymentDate: dateString,
  mode: z.enum(PAYMENT_MODES),
  reference: optionalText("Reference", 100),
  bankAccount: optionalText("Bank account", 100),
  amount: optMoney,
  tdsAmount: optMoney,
  remarks: optionalText("Remarks", 1000),
  /** Client receipts: an advance is not applied to bills; running bills recover it (a % of each bill). */
  isAdvance: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(8).max(100),
  allocations: z.array(allocationSchema).max(200).default([]),
});
export type PaymentInput = z.input<typeof paymentSchema>;

export const refundSchema = z.object({
  amount: moneyField.refine((v) => Number(v) > 0, "Must be greater than zero."),
  paymentDate: dateString,
  mode: z.enum(PAYMENT_MODES),
  reference: optionalText("Reference", 100),
  reason: z.string().trim().min(5, "Explain why the advance is refunded.").max(500),
  idempotencyKey: z.string().trim().min(8).max(100),
});

export const paymentListQuerySchema = z.object({
  direction: z.enum(["OUT", "IN"]).catch("OUT").default("OUT"),
  q: z.string().trim().max(100).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  partyId: uuid.optional().catch(undefined),
  advances: z.enum(["1"]).optional().catch(undefined),
  status: z.enum(["POSTED", "CANCELLED"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});
