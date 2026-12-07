import { z } from "zod";
import type Decimal from "decimal.js";
import type { JsonValue } from "@/lib/json";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { gstRateField, optMoney, optPct, optionalProjectIdField, qtyField, rateField } from "@/modules/commercial/pricing";
import { milestonesSchema } from "@/modules/commercial/payment-terms";


const optDate = z.union([dateString, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));
const optId = uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null));

export const rfqSchema = z.object({
  projectId: optionalProjectIdField,
  prId: optId,
  title: text("Title", 200, 3),
  deliveryLocationId: optId,
  deliveryAddress: optionalText("Delivery address", 500),
  requiredBy: optDate,
  responseDue: optDate,
  paymentTerms: optionalText("Payment terms", 300),
  freightTerms: optionalText("Freight terms", 300),
  taxTerms: optionalText("Tax terms", 300),
  validityDays: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number(v))).pipe(z.union([z.null(), z.number().int().min(1).max(365)])),
  specifications: optionalText("Specifications", 5000),
  supplierIds: z.array(uuid).min(1, "Invite at least one supplier."),
  lines: z
    .array(z.object({ itemId: uuid, itemBrandId: optId, acceptableBrands: optionalText("Acceptable brands", 300), quantity: qtyField, specifications: optionalText("Specifications", 500), prLineId: optId, requirementId: optId }))
    .min(1, "Add at least one material.")
    .max(200),
});

export const quotationSchema = z.object({
  rfqId: uuid,
  partyId: uuid,
  supplierRef: optionalText("Supplier reference", 80),
  quoteDate: dateString,
  validUntil: optDate,
  freight: optMoney,
  freightGstRate: optPct,
  paymentTerms: optionalText("Payment terms", 300),
  deliveryDays: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number(v))).pipe(z.union([z.null(), z.number().int().min(0).max(365)])),
  remarks: optionalText("Remarks", 1000),
  replacesId: optId,
  advancePct: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim())).pipe(z.union([z.null(), z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Percent.").refine((v) => Number(v) <= 100, "Max 100%.")])),
  creditDays: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number(v))).pipe(z.union([z.null(), z.number().int().min(0).max(365)])),
  warranty: optionalText("Warranty", 300),
  paymentMilestones: milestonesSchema.optional().nullable().transform((v) => (v && v.length ? v : null)),
  lines: z
    .array(z.object({ rfqLineId: uuid, itemBrandId: uuid, quantity: qtyField, rate: rateField, discountPct: optPct, gstRate: gstRateField, leadTimeDays: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number(v))).pipe(z.union([z.null(), z.number().int().min(0).max(365)])), remarks: optionalText("Remarks", 300), paymentTerms: optionalText("Item payment terms", 300) }))
    .min(1, "Quote at least one line.")
    .max(200),
});

export const addSuppliersSchema = z.object({ supplierIds: z.array(uuid).min(1, "Choose at least one supplier.") });


/** One line describing a supplier's payment terms (structured first, then free text). */
export function supplierTermsSummary(q: { advancePct: Decimal | null; creditDays: number | null; paymentTerms: string | null; paymentMilestones: JsonValue | null; warranty?: string | null }) {
  const parts: string[] = [];
  const ms = Array.isArray(q.paymentMilestones) ? (q.paymentMilestones as { label: string; basis: string; value: string }[]) : [];
  if (ms.length) parts.push(ms.map((m) => `${m.basis === "PERCENT" ? `${m.value}%` : `₹${m.value}`} ${m.label.toLowerCase()}`).join(", "));
  else if (q.advancePct && Number(q.advancePct) > 0) parts.push(`${Number(q.advancePct)}% advance`);
  if (q.creditDays !== null && q.creditDays !== undefined) parts.push(q.creditDays === 0 ? "payment on delivery" : `${q.creditDays} days credit`);
  if (q.paymentTerms) parts.push(q.paymentTerms);
  return parts.join(" · ") || null;
}


export const awardSchema = z.object({ version: z.number().int(), note: optionalText("Note", 1000), awards: z.array(z.object({ quotationLineId: uuid, quantity: z.union([z.string(), z.number()]).transform((v) => String(v).trim() || "0").pipe(z.string().regex(/^\d{1,11}(\.\d{1,3})?$/, "Quantity.")) })).max(1000) });

export const convertQuotationSchema = z.object({
  quotationId: uuid,
  expectedDate: optDate,
  /** Optional per-line quantities; default = what the supplier quoted, up to what is still open on the enquiry. */
  lines: z.array(z.object({ quotationLineId: uuid, quantity: z.union([z.string(), z.number()]).transform((v) => String(v).trim() || "0").pipe(z.string().regex(/^\d{1,11}(\.\d{1,3})?$/, "Quantity.")) })).max(200).optional(),
});


export const rfqListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(100).catch(20).default(20),
});
