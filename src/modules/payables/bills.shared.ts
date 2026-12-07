import { z } from "zod";
import { GSTIN_RE, TDS_SECTIONS } from "@/lib/gst";
import type { JsonValue } from "@/lib/json";
import { dateString, optionalText, text, uuid } from "@/lib/validations/common";
import { gstRateField, optMoney, optPct, qtyField, rateField } from "@/modules/commercial/pricing";
import type { MatchException } from "./match";


const optDate = z.union([dateString, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));
const optId = z.union([uuid, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));
const OPEN_PO = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"];

const billLineSchema = z.object({
  poLineId: optId,
  grnLineId: optId,
  itemBrandId: optId,
  description: text("Description", 300),
  hsnCode: optionalText("HSN", 10),
  unit: optionalText("Unit", 20),
  quantity: qtyField,
  rate: rateField,
  discountPct: optPct,
  gstRate: gstRateField,
});

export const billSchema = z.object({
  poId: optId,
  projectId: optId,
  partyId: optId,
  supplierInvoiceNo: text("Supplier invoice number", 50),
  invoiceDate: dateString,
  dueDate: optDate,
  supplierGstin: z
    .union([z.string(), z.null()])
    .optional()
    .transform((v) => (v ? v.trim().toUpperCase() : null))
    .pipe(z.union([z.null(), z.string().regex(GSTIN_RE, "Enter a valid 15-character GSTIN.")])),
  charges: optMoney,
  chargesGstRate: optPct,
  roundToRupee: z.boolean().default(false),
  tdsSection: z.union([z.enum(TDS_SECTIONS), z.literal(""), z.null()]).optional().transform((v) => (v ? v : null)),
  tdsRate: optPct,
  remarks: optionalText("Remarks", 1000),
  lines: z.array(billLineSchema).min(1, "Add at least one line.").max(200),
});

/** Stored in supplier_bills.exceptions. `grnApplied` records exactly what approval added to GRN lines. */
type ExceptionsJson = { list: MatchException[]; grnApplied?: Record<string, string> };
export const exceptionsOf = (j: JsonValue | null): ExceptionsJson => {
  if (j && typeof j === "object" && !Array.isArray(j) && Array.isArray((j as { list?: unknown }).list)) return j as unknown as ExceptionsJson;
  return { list: [] };
};

export const billListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  partyId: uuid.optional().catch(undefined),
  view: z.enum(["exceptions", "overdue", "unpaid", "approval"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});
