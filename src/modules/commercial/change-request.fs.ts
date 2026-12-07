import "server-only";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { usersById } from "@/lib/firebase/masters";
import { COL, type CollectionName } from "@/lib/firebase/paths";
import { auditTx, ref } from "@/lib/firebase/store";
import { parseInput, requirePermission } from "./core";
import { notifyTx, scopeFilter, superAdminIds } from "./core.fs";
import { CHANGE_LABEL, KINDS, changeRequestSchema, type ChangeRequestKind } from "./change-request.shared";
import type { Api } from "./change-request.types";

/** "Request change" on Firestore: audited, notifies every active Super Admin). */
const COLLECTION: Record<ChangeRequestKind, CollectionName> = {
  purchase_order: COL.purchaseOrders,
  grn: COL.grns,
  supplier_bill: COL.supplierBills,
  ra_bill: COL.raBills,
  payment: COL.payments,
  client_po: COL.clientPos,
  challan: COL.challans,
};

export const requestChange: Api["requestChange"] = async (actor, input) => {
  const data = parseInput(changeRequestSchema, input);
  const k = KINDS[data.kind];
  requirePermission(actor, k.perm);
  const [snap, visible] = await Promise.all([ref(actor.organizationId, COLLECTION[data.kind], data.id).get(), scopeFilter(actor)]);
  const doc = snap.data();
  if (!doc || !visible(doc.projectId ?? null)) throw new NotFoundError(k.label);
  if (actor.role === "SUPER_ADMIN") throw new ValidationError("You are the Super Admin — make the change on the document directly.");
  const admins = await superAdminIds(actor.organizationId);
  if (!admins.length) throw new ValidationError("No active Super Admin is set up to receive the request.");
  const me = (await usersById(actor.organizationId)).get(actor.id);
  const verb = CHANGE_LABEL[data.change];
  const link = `${k.path}/${data.id}`;
  await adminDb().runTransaction(async (tx) => {
    notifyTx(tx, actor.organizationId, admins, { type: "change_request", title: `${verb} requested: ${k.label} ${doc.number}`, body: `${me?.fullName ?? "A user"}: ${data.reason}`, link });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "change.requested", entityType: data.kind, entityId: data.id, projectId: doc.projectId ?? null, summary: `Requested Super Admin to ${verb.toLowerCase()} ${k.label.toLowerCase()} ${doc.number} – ${data.reason}` });
  });
  return { notified: admins.length };
};
