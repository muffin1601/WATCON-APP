import { can, type Actor } from "@/lib/permissions/definitions";

export function inventoryCapabilities(actor: Actor) {
  // Manual stock changes are owner-only (workflow v2); inward / outward are offered only to them.
  return { canView: can(actor, "items.view"), canManage: can(actor, "items.manage"), canPost: can(actor, "stock.adjust"), canAdjust: can(actor, "stock.adjust") };
}
