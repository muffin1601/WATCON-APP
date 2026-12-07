import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { NotFoundError } from "@/lib/errors";
import { usersById } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { col, toDateReq } from "@/lib/firebase/store";
import { resolveAccess } from "./access";
import type { Api } from "./activity.types";

/**
 * Audit-log timelines on Firestore. Indexed queries only:
 *   auditLog (entityType, entityId, createdAt↓)            — the record's own history
 *   auditLog (entityType, metadata.entityId, createdAt↓)   — its attachments' uploads / removals
 *   auditLog (projectId, createdAt↓)                        — a project's commercial activity
 */
type Row = DocumentData & { id: string };
const rowsOf = (snap: FirebaseFirestore.QuerySnapshot) => snap.docs.map((d) => ({ ...d.data(), id: d.id }) as Row);

export const entityActivity: Api["entityActivity"] = async (actor, entityType, entityId, take = 100) => {
  const access = await resolveAccess(actor, entityType, entityId);
  if (!access) throw new NotFoundError("Record");
  const audit = col(actor.organizationId, COL.auditLog);
  const [own, files, users] = await Promise.all([
    audit.where("entityType", "==", entityType).where("entityId", "==", entityId).orderBy("createdAt", "desc").limit(take).get(),
    audit.where("entityType", "==", "attachment").where("metadata.entityId", "==", entityId).orderBy("createdAt", "desc").limit(take).get(),
    usersById(actor.organizationId),
  ]);
  return [...rowsOf(own), ...rowsOf(files)]
    .sort((a, b) => toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime())
    .slice(0, take)
    .map((r) => ({ id: r.id, at: toDateReq(r.createdAt).toISOString(), actor: (r.actorId && users.get(r.actorId)?.fullName) || "System", action: r.action, summary: r.summary ?? r.action }));
};

export const projectCommercialActivity: Api["projectCommercialActivity"] = async (actor, projectId, take = 100) => {
  const access = await resolveAccess(actor, "project", projectId);
  if (!access) throw new NotFoundError("Project");
  const [snap, users] = await Promise.all([col(actor.organizationId, COL.auditLog).where("projectId", "==", projectId).orderBy("createdAt", "desc").limit(take).get(), usersById(actor.organizationId)]);
  return rowsOf(snap).map((r) => ({ id: r.id, at: toDateReq(r.createdAt).toISOString(), actor: (r.actorId && users.get(r.actorId)?.fullName) || "System", action: r.action, summary: r.summary ?? r.action, entityType: r.entityType, entityId: r.entityId ?? null }));
};
