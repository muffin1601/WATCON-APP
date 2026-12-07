import type { PermissionKey } from "@/lib/permissions/definitions";

export const ENTITY_PERMISSIONS: Record<string, PermissionKey> = {
  party: "parties.view", purchase_requisition: "pr.view", rfq: "rfq.view",
  supplier_quotation: "rfq.view", purchase_order: "po.view", grn: "grn.view",
  challan: "grn.view", client_po: "cpo.view", sales_order: "so.view",
  client_quotation: "so.view", so_amendment: "so.view", ra_bill: "rabill.view",
  supplier_bill: "bills.view", payment: "payments.view",
};
