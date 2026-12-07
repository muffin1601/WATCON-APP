import "server-only";
import { projectManageable, projectVisible, projectsById } from "@/lib/firebase/masters";
import { can } from "@/lib/permissions/definitions";
import type { Api } from "./project-access.types";

/** Project-level documents ("Documents & Proofs" tab) on Firestore. */
export const projectAccess: Api["projectAccess"] = async (actor, id) => {
  const p = (await projectsById(actor.organizationId)).get(id);
  if (!p || !projectVisible(actor, p)) return null;
  const member = projectManageable(actor, p);
  const uploader = member && (can(actor, "projects.edit") || can(actor, "grn.create") || can(actor, "mrp.manage") || can(actor, "rabill.manage") || can(actor, "po.create") || can(actor, "cpo.manage"));
  return { projectId: p.id, label: `${p.code} – ${p.name}`, canView: true, canUpload: uploader, locked: false };
};
