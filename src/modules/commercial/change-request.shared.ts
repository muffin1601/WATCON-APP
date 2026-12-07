import { z } from "zod";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";
import { text, uuid } from "@/lib/validations/common";

/**
 * "Request change" on a finalized document. Under the simplified workflow only the Super Admin may
 * amend / cancel / reverse finalized stock or money documents; everyone else raises a request here.
 * It is audited on the document and notifies every active Super Admin with a link — no new table,
 * no status change. The Super Admin then performs the change on the document (reason required).
 */
export const KINDS = {
  purchase_order: { label: "Purchase order", path: "/purchase-orders", perm: "po.view" },
  grn: { label: "Material receipt", path: "/site-receipts", perm: "grn.view" },
  supplier_bill: { label: "Supplier bill", path: "/supplier-bills", perm: "bills.view" },
  ra_bill: { label: "Running bill", path: "/running-bills", perm: "rabill.view" },
  payment: { label: "Payment", path: "/payments", perm: "payments.view" },
  client_po: { label: "Client PO", path: "/client-pos", perm: "cpo.view" },
  challan: { label: "Site challan", path: "/challans", perm: "grn.view" },
} as const satisfies Record<string, { label: string; path: string; perm: PermissionKey }>;

export type ChangeRequestKind = keyof typeof KINDS;

export const changeRequestSchema = z.object({
  kind: z.enum(Object.keys(KINDS) as [ChangeRequestKind, ...ChangeRequestKind[]]),
  id: uuid,
  change: z.enum(["AMEND", "CANCEL", "REVERSE", "OTHER"]).default("AMEND"),
  reason: text("What needs to change and why", 1000, 5),
});

export const CHANGE_LABEL = { AMEND: "Amend", CANCEL: "Cancel", REVERSE: "Reverse", OTHER: "Change" } as const;

/** Whether the "Request change" button applies (non-Super Admin with view access). */
export const canRequestChange = (actor: Actor, kind: ChangeRequestKind) => actor.role !== "SUPER_ADMIN" && can(actor, KINDS[kind].perm);
