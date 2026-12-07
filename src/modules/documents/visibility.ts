import "server-only";
import { can, type Actor } from "@/lib/permissions/definitions";
import { ENTITY_PERMISSIONS } from "./visibility.shared";

export { ENTITY_PERMISSIONS } from "./visibility.shared";

/**
 * Entity types whose files the actor may see in cross-record lists (project documents).
 * Metadata must obey module permissions, just like the actual download does.
 */
export function visibleAttachmentTypes(actor: Actor): Set<string> {
  return new Set(["project", ...Object.entries(ENTITY_PERMISSIONS).filter(([, p]) => can(actor, p)).map(([t]) => t)]);
}
