import { z } from "zod";
import { DOC_TYPE_KEYS, type DocType } from "@/lib/doc-numbering";
import { GSTIN_RE, GST_STATES, PAN_RE, gstinChecksumValid } from "@/lib/gst";
import { EDITABLE_ROLE_KEYS } from "@/lib/permissions/definitions";

const pct = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim() || "0")
  .pipe(z.string().regex(/^\d{1,2}(\.\d{1,2})?$/, "0–99.99 %"));

export const settingsSchema = z
  .object({
    gstin: z.string().trim().toUpperCase().optional().nullable().transform((v) => (v ? v : null)),
    pan: z.string().trim().toUpperCase().optional().nullable().transform((v) => (v ? v : null)),
    stateCode: z.string().trim().optional().nullable().transform((v) => (v ? v : null)).refine((v) => v === null || v in GST_STATES, "Choose a valid state."),
    enforceSegregation: z.boolean(),
    allowReceiptOnUnapprovedPo: z.boolean(),
    billMatchMode: z.enum(["TWO_WAY", "THREE_WAY"]),
    receiptTolerancePct: pct,
    rateTolerancePct: pct,
    poTerms: z.string().trim().max(5000).optional().nullable().transform((v) => (v ? v : null)),
    advanceDocument: z.enum(["PROFORMA", "TAX_INVOICE"]).optional().default("PROFORMA"),
  })
  .superRefine((v, ctx) => {
    if (v.gstin && (!GSTIN_RE.test(v.gstin) || !gstinChecksumValid(v.gstin))) ctx.addIssue({ code: "custom", path: ["gstin"], message: "Enter a valid GSTIN." });
    if (v.gstin && v.stateCode && v.gstin.slice(0, 2) !== v.stateCode) ctx.addIssue({ code: "custom", path: ["stateCode"], message: "State must match the GSTIN." });
    if (v.pan && !PAN_RE.test(v.pan)) ctx.addIssue({ code: "custom", path: ["pan"], message: "PAN format is AAAAA9999A." });
  });

export const seriesSchema = z.object({
  docType: z.enum(DOC_TYPE_KEYS as [DocType, ...DocType[]]),
  prefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{0,11}$/, "1–12 letters, digits or hyphens."),
  width: z.coerce.number().int().min(3).max(8),
  includeFiscalYear: z.boolean(),
});

export const limitSchema = z.object({
  roleKey: z.enum(EDITABLE_ROLE_KEYS as [string, ...string[]]),
  docType: z.enum(DOC_TYPE_KEYS as [DocType, ...DocType[]]),
  maxAmount: z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.union([z.literal(""), z.string().regex(/^\d{1,14}(\.\d{1,2})?$/, "Enter an amount.")])),
});

