import { z } from "zod";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { milestonesSchema } from "@/modules/commercial/payment-terms";
import { gstRateField, optPct, projectIdField, qtyField, rateField } from "@/modules/commercial/pricing";
import { optDate, optId } from "./shared";

export const SO_LINE_KINDS = ["MATERIAL", "SERVICE", "INSTALLATION"] as const;

const soLineSchema = z.object({
  id: optId,
  clientPoLineId: optId,
  itemBrandId: optId,
  /** MATERIAL (needs an item–brand; drives planning) · SERVICE · INSTALLATION. Default: MATERIAL when an item is picked. */
  kind: z.enum(SO_LINE_KINDS).optional(),
  description: optionalText("Description", 500),
  hsnSac: optionalText("HSN/SAC", 10),
  unit: optionalText("Unit", 20),
  quantity: qtyField,
  rate: rateField,
  discountPct: optPct,
  gstRate: gstRateField,
  /**
   * INSTALLATION lines added from a material line remember how the charge was entered (shown again on edit):
   * PERCENT of the material line's net rate, or ₹ PER_UNIT. Quantity / rate stay the billed truth.
   */
  installBasis: z.enum(["PERCENT", "PER_UNIT"]).nullable().optional(),
  installValue: z.string().trim().regex(/^\d{1,12}(\.\d{1,4})?$/, "Enter a valid installation value.").nullable().optional(),
});

const headerFields = {
  deliveryDate: optDate,
  deliveryAddress: optionalText("Delivery address", 500),
  deliverySchedule: optionalText("Delivery schedule", 1000),
  billingSchedule: optionalText("Billing schedule", 1000),
  paymentTerms: optionalText("Payment terms", 500),
  notes: optionalText("Notes", 2000),
  lines: z.array(soLineSchema).min(1, "Add at least one line.").max(500),
};

export const soSchema = z.object({
  projectId: projectIdField,
  partyId: uuid,
  clientPoId: optId,
  orderDate: dateString,
  ...headerFields,
  /** Payment schedule; omitted = unchanged (none on create). The form defaults to 50% / 40% / 10%. */
  milestones: milestonesSchema.optional(),
});
export const soAmendmentSchema = z.object({ reason: text("Reason", 1000, 5), ...headerFields });

export const soListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  partyId: uuid.optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});
