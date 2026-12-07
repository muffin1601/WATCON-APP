import { z } from "zod";
import { optionalText, uuid } from "@/lib/validations/common";
import { qtyField } from "@/modules/commercial/pricing";

export const siteIssueSchema = z.object({
  projectId: uuid,
  fromLocationId: uuid,
  clientKey: z.string().uuid(),
  /** true = issue now (stock leaves the warehouse into transit); false = save a draft challan. */
  issueNow: z.boolean().default(true),
  vehicleNo: optionalText("Vehicle no.", 30),
  driverName: optionalText("Driver", 120),
  driverPhone: optionalText("Driver phone", 20),
  remarks: optionalText("Remarks", 1000),
  /**
   * soLineId (optional): the sales-order line this material is issued for, so billing never mixes orders.
   * Omitted: linked automatically when only one confirmed order of the project carries the material;
   * otherwise left unlinked and shared oldest-order-first when billing.
   */
  lines: z.array(z.object({ itemBrandId: uuid, requirementId: uuid.optional().nullable(), soLineId: uuid.optional().nullable(), quantity: qtyField })).min(1, "Select at least one item to issue.").max(200),
});
