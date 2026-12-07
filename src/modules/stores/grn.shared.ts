import { z } from "zod";
import { dateString, optionalText, uuid } from "@/lib/validations/common";
import { qtyOrZero } from "@/modules/commercial/pricing";

const optId = uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null));
const coord = (min: number, max: number) => z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number(v))).pipe(z.union([z.null(), z.number().min(min).max(max)]));

export const grnSchema = z.object({
  clientKey: z.string().uuid(),
  poId: optId,
  challanId: optId,
  /** PO receipts only: where the material is taken into stock. Empty = the PO's delivery location. */
  locationId: optId,
  receiptDate: dateString,
  supplierChallanNo: optionalText("Supplier challan no.", 60),
  supplierInvoiceNo: optionalText("Supplier invoice no.", 60),
  vehicleNo: optionalText("Vehicle no.", 30),
  receivedByName: optionalText("Received by", 120),
  remarks: optionalText("Remarks", 1000),
  latitude: coord(-90, 90),
  longitude: coord(-180, 180),
  submit: z.boolean().default(false),
  lines: z
    .array(z.object({ poLineId: optId, challanLineId: optId, receivedQty: qtyOrZero, damagedQty: qtyOrZero.optional().default("0"), rejectedQty: qtyOrZero.optional().default("0"), remarks: optionalText("Remarks", 300) }))
    .min(1)
    .max(200),
});

export const grnListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  poId: uuid.optional().catch(undefined),
  discrepancy: z.enum(["1"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});
