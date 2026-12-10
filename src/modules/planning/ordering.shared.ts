import { z } from "zod";
import { dateString, optionalText, uuid } from "@/lib/validations/common";
import { qtyField, rateField } from "@/modules/commercial/pricing";

const optId = uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null));
const optDate = z.union([dateString, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));

export const planLine = z.object({
  /** Requirement id, or empty for a general-stock line that has no requirement yet. */
  requirementId: optId,
  itemBrandId: uuid,
  quantity: qtyField,
  rate: z.union([rateField, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null)),
});

export const planPoSchema = z.object({
  partyId: uuid,
  expectedDate: optDate,
  deliveryLocationId: uuid.optional().nullable().or(z.literal("")).transform((v) => v || null),
  lines: z.array(planLine).min(1, "Select at least one line.").max(200),
});

export const planRfqSchema = z.object({
  supplierIds: z.array(uuid).min(1, "Invite at least one supplier."),
  title: optionalText("Title", 200),
  responseDue: optDate,
  requiredBy: optDate,
  deliveryLocationId: optId,
  paymentTerms: optionalText("Payment terms", 300),
  freightTerms: optionalText("Freight terms", 300),
  taxTerms: optionalText("Tax terms", 300),
  lines: z.array(planLine).min(1, "Select at least one line.").max(200),
});

