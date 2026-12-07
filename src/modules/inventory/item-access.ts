import "server-only";
import { can } from "@/lib/permissions/definitions";
import type { AccessResolver } from "@/modules/documents/access";

/**
 * Attachment access for an item (product pictures).
 * Everyone who may view stock may see the pictures; only item managers may add them, and only to active items.
 */
export const itemAccess: AccessResolver = async (actor, id) => {
  if (!can(actor, "items.view")) return null;
  const { loadAll } = await import("@/lib/firebase/store");
  const { COL } = await import("@/lib/firebase/paths");
  const item = (await loadAll(actor.organizationId, COL.items)).get(id);
  if (!item) return null;
  return { projectId: null, label: `${item.code} – ${item.name}`, canView: true, canUpload: can(actor, "items.manage") && item.status === "ACTIVE", locked: false };
};
