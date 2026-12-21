import { z } from "zod";
import { dateString, optionalText, uuid } from "@/lib/validations/common";
import { qtyField } from "@/modules/commercial/pricing";

export const CHALLAN_TYPES = ["ISSUE_TO_SITE", "SITE_TO_SITE", "RETURN_TO_STORE", "RETURN_TO_SUPPLIER", "CLIENT_DELIVERY"] as const;

const optId = uuid.optional().nullable().or(z.literal("")).transform((v) => (v ? v : null));
const optDate = z.union([dateString, z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));

export const challanSchema = z.object({
  type: z.enum(CHALLAN_TYPES),
  projectId: optId,
  /** Not used for a direct-from-supplier challan (the server uses the "Direct supply" location). */
  fromLocationId: optId,
  /**
   * CLIENT_DELIVERY only: material goes straight from the supplier (`poId`) to the client's site. On dispatch the
   * PO receipt and the client delivery are posted together.
   */
  direct: z.boolean().optional().default(false),
  toLocationId: optId,
  partyId: optId,
  poId: optId,
  soId: optId,
  /** CLIENT_DELIVERY only: a delivery address of the client's book to ship to; blank = the order's own ship-to. */
  shipToAddressId: z.string().trim().max(64).optional().nullable().transform((v) => (v ? v : null)),
  dispatchDate: dateString,
  expectedDate: optDate,
  vehicleNo: optionalText("Vehicle no.", 30),
  transporter: optionalText("Transporter", 120),
  lrNumber: optionalText("LR / docket no.", 60),
  driverName: optionalText("Driver", 120),
  driverPhone: optionalText("Driver phone", 20),
  senderName: optionalText("Sender", 120),
  receiverName: optionalText("Receiver", 120),
  remarks: optionalText("Remarks", 1000),
  lines: z.array(z.object({ itemBrandId: uuid, quantity: qtyField, poLineId: optId, soLineId: optId, remarks: optionalText("Remarks", 300) })).min(1, "Add at least one line.").max(200),
});

export const CHALLAN_TYPE_LABELS: Record<(typeof CHALLAN_TYPES)[number], string> = {
  ISSUE_TO_SITE: "Material issue to site",
  SITE_TO_SITE: "Site-to-site transfer",
  RETURN_TO_STORE: "Return to store",
  RETURN_TO_SUPPLIER: "Return to supplier",
  CLIENT_DELIVERY: "Client delivery",
};

export const challanListQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  status: z.string().max(30).optional().catch(undefined),
  type: z.enum(CHALLAN_TYPES).optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(20).default(20),
});
