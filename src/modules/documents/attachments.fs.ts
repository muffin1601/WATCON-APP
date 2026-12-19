import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DocumentData } from "firebase-admin/firestore";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { AttachmentError, getAttachment, readAttachmentBytes, signedDownloadUrl, storeAttachment } from "@/lib/firebase/attachments";
import { attachmentThumbnail, isThumbnailable } from "@/lib/firebase/thumbnails";
import { cancelUpload, directUploadsAvailable, finalizeUpload, findBrokenAttachments, openUploadSession, receiveUploadBytes, uploadLimitBytes, type UploadTarget } from "@/lib/firebase/uploads";
import { usersById } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, nowTs, ref, toDate, toDateReq } from "@/lib/firebase/store";
import { can, type Actor } from "@/lib/permissions/definitions";
import { maxUploadBytes } from "@/lib/storage";
import { ALLOWED_TYPES, sniffMime } from "@/lib/storage/sniff";
import { parseInput, segregationBlocks } from "@/modules/commercial/core";
import { commercialSettingsFs } from "@/modules/settings/settings.fs";
import { resolveAccess } from "./access";
import type { Api, AttachmentView } from "./attachments.types";
import { ATTACHMENT_CATEGORIES } from "./categories";
import { metaSchema } from "./attachments.shared";
import { visibleAttachmentTypes } from "./visibility";

/**
 * Evidence / attachments on Firebase (Batch 3) — built on the
 * Batch 1 Cloud Storage service (lib/firebase/attachments.ts): private bucket, sniffed type, size
 * limit, SHA-256 re-checked on download, archive instead of delete, `locked` proof on finalized records.
 * Authorisation always goes through the owning record's resolver (documents/access.ts).
 * Only stored, non-archived (`deleted == false`) files exist for lists and mandatory-proof checks.
 */

async function accessOrThrow(actor: Actor, entityType: string, entityId: string) {
  const access = await resolveAccess(actor, entityType, entityId);
  if (!access || !access.canView) throw new NotFoundError("Record");
  return access;
}

/** Same messages as the PostgreSQL service (checked before any byte is stored). */
function checkFile(bytes: Uint8Array, fileName: string, field: "file" | "evidence") {
  if (!bytes.length) throw new ValidationError(field === "file" ? "The file is empty." : "The evidence file is empty.", { [field]: field === "file" ? "The file is empty." : "Empty file." });
  if (bytes.length > maxUploadBytes()) throw new ValidationError(`Files must be ${Math.round(maxUploadBytes() / 1048576)} MB or smaller.`, { [field]: "File is too large." });
  if (!sniffMime(bytes, fileName)) throw new ValidationError(`Unsupported ${field === "file" ? "file type" : "evidence file"}. Allowed: ${Object.values(ALLOWED_TYPES).map((t) => t.label).join(", ")}.`, { [field]: "Unsupported file type." });
}

function mapStorageError(e: unknown): never {
  if (e instanceof AttachmentError) {
    if (e.code === "NOT_FOUND") throw new NotFoundError("File");
    // The bytes never arrived (browser closed / lost signal): the client re-sends them, then completes again.
    if (e.code === "NOT_UPLOADED") throw new ConflictError(e.message, { upload: "missing" });
    if (e.code === "INTEGRITY") throw new ConflictError("This file failed its integrity check and cannot be served. Contact an administrator.");
    if (e.code === "LOCKED") throw new ValidationError("Evidence attached to a posted or approved record is retained and cannot be removed.");
    throw new ValidationError(e.message, { file: e.message });
  }
  throw e;
}

const live = (orgId: string, entityType: string, entityId: string) => col(orgId, COL.attachments).where("entityType", "==", entityType).where("entityId", "==", entityId).where("deleted", "==", false).orderBy("createdAt", "desc");

export const uploadAttachment: Api["uploadAttachment"] = async (actor, input) => {
  const meta = parseInput(metaSchema, input);
  const access = await accessOrThrow(actor, meta.entityType, meta.entityId);
  if (!access.canUpload) throw new ForbiddenError("You cannot add documents to this record.");
  checkFile(input.bytes, input.fileName, "file");

  let previous: { id: string; version: number } | null = null;
  if (meta.replacesId) {
    const snap = await ref(actor.organizationId, COL.attachments, meta.replacesId).get();
    const d = snap.data();
    if (!d || d.deleted === true || d.entityType !== meta.entityType || d.entityId !== meta.entityId) throw new NotFoundError("Previous version");
    const newer = await col(actor.organizationId, COL.attachments).where("previousVersionId", "==", meta.replacesId).limit(1).get();
    if (!newer.empty) throw new ConflictError("A newer version of this file already exists. Reload and replace the latest version.");
    previous = { id: snap.id, version: d.version ?? 1 };
  }
  const id = randomUUID();
  const capture = meta.latitude !== null && meta.latitude !== undefined && meta.longitude !== null && meta.longitude !== undefined ? { latitude: meta.latitude, longitude: meta.longitude, accuracyM: meta.accuracyM ?? undefined, capturedAt: meta.capturedAt ? new Date(meta.capturedAt) : undefined } : null;
  const label = meta.category.replace(/_/g, " ").toLowerCase();
  try {
    const rec = await storeAttachment(actor, {
      id,
      entityType: meta.entityType,
      entityId: meta.entityId,
      projectId: access.projectId,
      category: meta.category,
      description: meta.description,
      fileName: input.fileName,
      bytes: input.bytes,
      capture,
      version: previous ? previous.version + 1 : 1,
      previousVersionId: previous?.id ?? null,
      // Two people replacing the same version at once: one key per replaced file → only one new version.
      idempotencyKey: previous ? `replace_${previous.id}` : undefined,
      audit: { action: previous ? "attachment.new_version" : "attachment.uploaded", summary: `${previous ? `Uploaded version ${previous.version + 1} of` : "Attached"} ${input.fileName} (${label}) to ${access.label}` },
    });
    if (rec.id !== id) throw new ConflictError("A newer version of this file already exists. Reload and replace the latest version.");
    return { id: rec.id, fileName: rec.fileName, version: previous ? previous.version + 1 : 1 } as Awaited<ReturnType<Api["uploadAttachment"]>>;
  } catch (e) {
    mapStorageError(e);
  }
};

function view(d: DocumentData & { id: string }, users: Map<string, { fullName: string }>, byId: Map<string, DocumentData & { id: string }>): AttachmentView {
  const history: AttachmentView["history"] = [];
  let prev = d.previousVersionId ? byId.get(d.previousVersionId) : undefined;
  while (prev) {
    history.push({ id: prev.id, version: prev.version ?? 1, fileName: prev.fileName, createdAt: toDateReq(prev.createdAt).toISOString(), uploadedBy: users.get(prev.uploadedById)?.fullName ?? "—" });
    prev = prev.previousVersionId ? byId.get(prev.previousVersionId) : undefined;
  }
  const lat = d.capture?.latitude;
  const lng = d.capture?.longitude;
  return {
    id: d.id,
    fileName: d.fileName,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    category: d.category,
    description: d.description ?? null,
    version: d.version ?? 1,
    verificationStatus: d.verificationStatus ?? "PENDING",
    /** Locked as evidence of a posted / dispatched record: retained, never deleted. */
    locked: d.locked === true,
    verificationNote: d.verificationNote ?? null,
    verifiedBy: d.verifiedById ? (users.get(d.verifiedById)?.fullName ?? null) : null,
    verifiedAt: toDate(d.verifiedAt)?.toISOString() ?? null,
    uploadedBy: users.get(d.uploadedById)?.fullName ?? "—",
    uploadedById: d.uploadedById,
    createdAt: toDateReq(d.createdAt).toISOString(),
    sha256: d.sha256,
    hasLocation: typeof lat === "number",
    latitude: typeof lat === "number" ? lat.toFixed(6) : null,
    longitude: typeof lng === "number" ? lng.toFixed(6) : null,
    history,
  };
}

export const listAttachments: Api["listAttachments"] = async (actor, entityType, entityId) => {
  const access = await accessOrThrow(actor, entityType, entityId);
  const [snap, users, settings] = await Promise.all([live(actor.organizationId, entityType, entityId).limit(200).get(), usersById(actor.organizationId), commercialSettingsFs(actor.organizationId)]);
  const rows = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as DocumentData & { id: string });
  const superseded = new Set(rows.map((r) => r.previousVersionId).filter(Boolean) as string[]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return {
    items: rows.filter((r) => !superseded.has(r.id)).map((r) => view(r, users, byId)),
    canUpload: access.canUpload,
    canVerify: can(actor, "attachments.verify"),
    canDelete: access.canUpload && !access.locked,
    locked: access.locked,
    enforceSegregation: settings.enforceSegregation && actor.role !== "SUPER_ADMIN",
    maxUploadMb: Math.round(uploadLimitBytes() / 1048576),
  };
};

// ───────────────────── Direct-to-Storage uploads (Batch 5) ─────────────────────

const startSchema = metaSchema.extend({ fileName: z.string().min(1).max(255), sizeBytes: z.coerce.number().int().positive(), declaredType: z.string().max(100).optional().default("") });

/** Step 1: authorise, validate announced name / size / type, open the session and hand out the upload target. */
export async function startUpload(actor: Actor, input: unknown): Promise<UploadTarget> {
  const data = parseInput(startSchema, input);
  const access = await accessOrThrow(actor, data.entityType, data.entityId);
  if (!access.canUpload) throw new ForbiddenError("You cannot add documents to this record.");
  let previous: { id: string; version: number } | null = null;
  if (data.replacesId) previous = await previousVersionOf(actor, data.entityType, data.entityId, data.replacesId);
  const label = data.category.replace(/_/g, " ").toLowerCase();
  const capture = data.latitude !== null && data.latitude !== undefined && data.longitude !== null && data.longitude !== undefined ? { latitude: data.latitude, longitude: data.longitude, accuracyM: data.accuracyM ?? undefined, capturedAt: data.capturedAt ? new Date(data.capturedAt) : undefined } : null;
  try {
    return await openUploadSession(
      actor,
      {
        id: randomUUID(),
        entityType: data.entityType,
        entityId: data.entityId,
        projectId: access.projectId,
        category: data.category,
        fileName: data.fileName,
        sizeBytes: data.sizeBytes,
        declaredType: data.declaredType,
        description: data.description,
        capture,
        version: previous ? previous.version + 1 : 1,
        previousVersionId: previous?.id ?? null,
        audit: { action: previous ? "attachment.new_version" : "attachment.uploaded", summary: `${previous ? `Uploaded version ${previous.version + 1} of` : "Attached"} ${data.fileName} (${label}) to ${access.label}` },
      },
      "",
    );
  } catch (e) {
    mapStorageError(e);
  }
}

async function previousVersionOf(actor: Actor, entityType: string, entityId: string, replacesId: string) {
  const snap = await ref(actor.organizationId, COL.attachments, replacesId).get();
  const d = snap.data();
  if (!d || d.deleted === true || d.entityType !== entityType || d.entityId !== entityId) throw new NotFoundError("Previous version");
  if (d.superseded === true) throw new ConflictError("A newer version of this file already exists. Reload and replace the latest version.");
  return { id: snap.id, version: (d.version ?? 1) as number };
}

/** Step 2 (proxy mode only): bytes PUT to the app are written to the session's object. */
export async function receiveUpload(actor: Actor, sessionId: string, bytes: Uint8Array): Promise<void> {
  try {
    await receiveUploadBytes(actor, sessionId, bytes);
  } catch (e) {
    mapStorageError(e);
  }
}

/** Step 3: validate the stored object (exists, size, real type, hash) and create the attachment. Idempotent. */
export async function completeUpload(actor: Actor, sessionId: string): Promise<{ id: string; fileName: string; version: number }> {
  try {
    const rec = await finalizeUpload(actor, sessionId, async (s) => {
      // Re-authorise AFTER the bytes arrived: the record may have been posted / the role changed meanwhile.
      const access = await accessOrThrow(actor, s.entityType, s.entityId);
      if (!access.canUpload) throw new ForbiddenError("You cannot add documents to this record.");
      if (s.previousVersionId) await previousVersionOf(actor, s.entityType, s.entityId, s.previousVersionId);
    });
    return { id: rec.id, fileName: rec.fileName, version: (await ref(actor.organizationId, COL.attachments, rec.id).get()).get("version") ?? 1 };
  } catch (e) {
    mapStorageError(e);
  }
}

export async function abandonUpload(actor: Actor, sessionId: string): Promise<void> {
  try {
    await cancelUpload(actor, sessionId);
  } catch (e) {
    if (e instanceof AttachmentError && e.code === "NOT_FOUND") return;
    throw e;
  }
}

/** Authorised thumbnail of an image attachment (cached WebP). */
export async function readThumbnail(actor: Actor, id: string): Promise<{ bytes: Buffer; sha256: string }> {
  try {
    const rec = await getAttachment(actor, id);
    await accessOrThrow(actor, rec.entityType, rec.entityId);
    if (!isThumbnailable(rec.mimeType)) throw new NotFoundError("Preview");
    return await attachmentThumbnail(actor, id);
  } catch (e) {
    mapStorageError(e);
  }
}

/**
 * How a download should be served. Small files are streamed by the server (their SHA-256 is re-checked
 * on the way); larger ones — beyond what a serverless response can carry — get a 60-second signed URL
 * AFTER the access check. Never a permanent public URL.
 */
export async function downloadPlan(actor: Actor, id: string, inline = false): Promise<{ kind: "redirect"; url: string } | { kind: "stream" }> {
  const rec = await getAttachment(actor, id).catch(mapStorageError);
  await accessOrThrow(actor, rec.entityType, rec.entityId);
  if (rec.sizeBytes <= STREAM_LIMIT_BYTES || !directUploadsAvailable()) return { kind: "stream" };
  return { kind: "redirect", url: await signedDownloadUrl(actor, id, 60, inline) };
}
const STREAM_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * Mandatory-proof verification: the files that count must be backed by a real, intact object stored under THIS
 * record. Returns the names of files that fail (empty = proof is genuinely stored).
 */
export async function brokenProofFilesFs(orgId: string, entityType: string, entityId: string, files: { id: string; fileName: string }[]): Promise<string[]> {
  const broken = new Set(await findBrokenAttachments(orgId, files.map((f) => ({ id: f.id, entityType, entityId }))));
  return files.filter((f) => broken.has(f.id)).map((f) => f.fileName);
}

/** Bytes for download; integrity re-checked against the stored SHA-256. */
export const readAttachment: Api["readAttachment"] = async (actor, id) => {
  try {
    const rec = await getAttachment(actor, id);
    await accessOrThrow(actor, rec.entityType, rec.entityId);
    const { bytes } = await readAttachmentBytes(actor, id);
    return { bytes, fileName: rec.fileName, mimeType: rec.mimeType };
  } catch (e) {
    if (e instanceof AttachmentError && e.code === "INTEGRITY") console.error("[attachment-integrity]", id, "stored hash mismatch");
    mapStorageError(e);
  }
};

const verifySchema = z.object({ status: z.enum(["VERIFIED", "REJECTED"]), note: z.string().trim().max(500).optional().nullable().transform((v) => (v ? v : null)) });

export const verifyAttachment: Api["verifyAttachment"] = async (actor, id, input) => {
  if (!can(actor, "attachments.verify")) throw new ForbiddenError();
  const data = parseInput(verifySchema, input);
  if (data.status === "REJECTED" && !data.note) throw new ValidationError("Give a reason when rejecting evidence.", { note: "Reason is required." });
  const r = ref(actor.organizationId, COL.attachments, id);
  const row = (await r.get()).data();
  if (!row || row.deleted === true) throw new NotFoundError("File");
  const access = await accessOrThrow(actor, row.entityType, row.entityId);
  const settings = await commercialSettingsFs(actor.organizationId);
  if (segregationBlocks(actor, settings.enforceSegregation, row.uploadedById)) throw new ForbiddenError("Separation of duties: you cannot verify evidence you uploaded.");
  await adminDb().runTransaction(async (tx) => {
    const fresh = await tx.get(r);
    if (!fresh.exists || fresh.get("deleted") === true) throw new NotFoundError("File");
    tx.update(r, { verificationStatus: data.status, verificationNote: data.note, verifiedById: actor.id, verifiedAt: nowTs() });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: `attachment.${data.status.toLowerCase()}`, entityType: "attachment", entityId: id, projectId: access.projectId, summary: `${data.status === "VERIFIED" ? "Verified" : "Rejected"} ${row.fileName} on ${access.label}${data.note ? ` – ${data.note}` : ""}`, metadata: { entityType: row.entityType, entityId: row.entityId } });
  });
};

const deleteSchema = z.object({ reason: z.string().trim().min(3, "Give a reason.").max(300) });

/** Archive (bytes kept); evidence on posted / approved records and verified files are retained. */
export const deleteAttachment: Api["deleteAttachment"] = async (actor, id, input) => {
  const data = parseInput(deleteSchema, input);
  const r = ref(actor.organizationId, COL.attachments, id);
  const row = (await r.get()).data();
  if (!row || row.deleted === true) throw new NotFoundError("File");
  const access = await accessOrThrow(actor, row.entityType, row.entityId);
  if (access.locked || row.locked === true) throw new ValidationError("Evidence attached to a posted or approved record is retained and cannot be removed.");
  if (!access.canUpload) throw new ForbiddenError();
  if (row.verificationStatus === "VERIFIED") throw new ValidationError("Verified evidence cannot be removed.");
  await adminDb().runTransaction(async (tx) => {
    const fresh = await tx.get(r);
    const d = fresh.data();
    if (!d || d.deleted === true) throw new NotFoundError("File");
    if (d.locked === true) throw new ValidationError("Evidence attached to a posted or approved record is retained and cannot be removed.");
    if (d.verificationStatus === "VERIFIED") throw new ValidationError("Verified evidence cannot be removed.");
    tx.update(r, { deleted: true, deletedById: actor.id, deletedAt: nowTs(), deleteReason: data.reason });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "attachment.removed", entityType: "attachment", entityId: id, projectId: access.projectId, summary: `Removed ${row.fileName} from ${access.label} – ${data.reason}`, metadata: { entityType: row.entityType, entityId: row.entityId } });
  });
};

/** Project "Documents & Proofs": every live, latest-version file of the project and its records. */
export const listProjectDocuments: Api["listProjectDocuments"] = async (actor, projectId, opts) => {
  const access = await resolveAccess(actor, "project", projectId);
  if (!access) throw new NotFoundError("Project");
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = 30;
  const types = [...visibleAttachmentTypes(actor)].slice(0, 30);
  // Every filter is part of the query (visible record types, newest versions only, category), so a page costs
  // ONE count aggregation + at most (offset + 30) document reads — never the whole project's files.
  let q = col(actor.organizationId, COL.attachments).where("projectId", "==", projectId).where("deleted", "==", false).where("superseded", "==", false);
  if (opts.category) q = q.where("category", "==", opts.category);
  q = q.where("entityType", "in", types);
  const [count, snap, users] = await Promise.all([q.count().get(), q.orderBy("createdAt", "desc").offset((page - 1) * pageSize).limit(pageSize).get(), usersById(actor.organizationId)]);
  const pageRows = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as DocumentData & { id: string });
  return {
    total: count.data().count,
    page,
    pageSize,
    rows: pageRows.map((r) => ({ id: r.id, fileName: r.fileName, mimeType: r.mimeType, sizeBytes: r.sizeBytes, category: r.category, entityType: r.entityType, entityId: r.entityId, verificationStatus: r.verificationStatus ?? "PENDING", uploadedBy: users.get(r.uploadedById)?.fullName ?? "—", createdAt: toDateReq(r.createdAt).toISOString(), version: r.version ?? 1 })),
  } as Awaited<ReturnType<Api["listProjectDocuments"]>>;
};

/**
 * Stores evidence in a transaction-safe way (manual stock evidence, payment proofs …).
 *
 * Firestore cannot write Cloud Storage bytes inside a Firestore transaction, so evidence is stored
 * FIRST and referenced by the business transaction:
 *   1. const ev = await storeEvidenceFs(actor, { entityType, entityId, …, idempotencyKey });
 *        entityId must be known up front (e.g. the deterministic movement id); idempotencyKey = the
 *        form's submission key (a retried submit stores the file once).
 *   2. inside adminDb().runTransaction: …business reads / writes…; lockAttachmentsInTx(tx, orgId, [ev.id])
 *        (lib/firebase/attachments) — the file can then never be archived.
 * If the business transaction fails the file stays attached to a record that does not exist: it is
 * invisible (access resolves to null) and reported by the daily `attachmentOrphanReport` function.
 */
export async function storeEvidenceFs(actor: Actor, opts: { entityType: string; entityId: string; projectId: string | null; label: string; category: (typeof ATTACHMENT_CATEGORIES)[number]; description?: string | null; fileName: string; bytes: Uint8Array; idempotencyKey: string }): Promise<{ id: string }> {
  checkFile(opts.bytes, opts.fileName, "evidence");
  try {
    const rec = await storeAttachment(actor, {
      id: randomUUID(),
      entityType: opts.entityType,
      entityId: opts.entityId,
      projectId: opts.projectId,
      category: opts.category,
      description: opts.description ?? null,
      fileName: opts.fileName,
      bytes: opts.bytes,
      idempotencyKey: `evidence_${opts.idempotencyKey}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128),
      audit: { action: "attachment.uploaded", summary: `Attached evidence ${opts.fileName} to ${opts.label}` },
    });
    return { id: rec.id };
  } catch (e) {
    mapStorageError(e);
  }
}

/** Live (stored, non-archived) files of one record for mandatory-proof checks: category + type only. */
export async function proofFilesFs(orgId: string, entityType: string, entityId: string): Promise<{ id: string; category: string; mimeType: string; fileName: string }[]> {
  const snap = await live(orgId, entityType, entityId).limit(200).get();
  return snap.docs.map((d) => ({ id: d.id, category: d.get("category"), mimeType: d.get("mimeType"), fileName: d.get("fileName") }));
}
