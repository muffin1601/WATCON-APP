import { z } from "zod";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { optMoney, qtyOrZero } from "@/modules/commercial/pricing";

const raLineSchema = z.object({ clientPoLineId: uuid, claimedQty: qtyOrZero, measurementRef: optionalText("Measurement ref", 100), remarks: optionalText("Remarks", 300) });
export const raSchema = z.object({
  clientPoId: uuid,
  billDate: dateString,
  periodFrom: dateString,
  periodTo: dateString,
  otherDeductions: optMoney,
  deductionNotes: optionalText("Deduction notes", 1000),
  remarks: optionalText("Remarks", 2000),
  lines: z.array(raLineSchema).min(1, "Claim at least one line.").max(500),
});
export const certifySchema = z.object({
  clientCertRef: text("Client certificate reference", 100),
  clientCertDate: dateString,
  otherDeductions: optMoney,
  deductionNotes: optionalText("Deduction notes", 1000),
  lines: z.array(z.object({ lineId: uuid, certifiedQty: qtyOrZero })).min(1).max(500),
});

export const raListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  clientPoId: uuid.optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});
