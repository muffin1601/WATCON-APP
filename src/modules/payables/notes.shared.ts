import { z } from "zod";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { gstRateField, moneyField } from "@/modules/commercial/pricing";

const optId = z.union([uuid, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));

export const noteSchema = z.object({
  noteType: z.enum(["CREDIT", "DEBIT"]),
  partyRole: z.literal("SUPPLIER").default("SUPPLIER"),
  supplierBillId: optId,
  noteDate: dateString,
  partyNoteRef: optionalText("Party reference", 50),
  reason: text("Reason", 500, 3),
  taxable: moneyField.refine((v) => Number(v) > 0, "Must be greater than zero."),
  gstRate: gstRateField,
});

export const noteListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  partyRole: z.enum(["SUPPLIER"]).optional().catch(undefined),
  status: z.enum(["DRAFT", "APPROVED", "CANCELLED"]).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});
