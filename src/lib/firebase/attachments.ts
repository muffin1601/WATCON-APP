import "server-only";
import { createHash } from "node:crypto";
import { FieldValue, Timestamp, type DocumentData, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { ALLOWED_TYPES, safeFileName, sniffMime, type AllowedMime } from "@/lib/storage/sniff";
import { adminBucket, adminDb } from "./admin";
import { COL, attachmentObjectPath, colPath, docPath } from "./paths";

/**
 * Attachment service on Firebase (private Cloud Storage + Firestore metadata).
 * Built for the material-receipt proof workflow (photos, supplier challan / invoice, POD).
 *
 * Guarantees
 *  - The bucket is private: Storage rules deny every client; bytes are written and read
 *    only here, with the Admin SDK. Downloads are streamed by the server or handed out as
 *    short-lived signed URLs after the caller has checked access.
 *  - The real type is sniffed from the bytes (browser MIME / extension never trusted).
 *  - Object paths and ids are server-generated; an object is never overwritten
 *    (`ifGenerationMatch: 0`).
 *  - SHA-256 is stored and re-checked on every read.
 *  - Metadata, the audit entry and the idempotency marker are written in ONE Firestore
 *    transaction; if it fails the uploaded object is removed (best effort — see SECURITY.md
 *    for the orphan sweep).
 *  - Files are never hard-deleted by the app (archive rule); `locked` files (e.g. proof on a
 *    posted receipt) cannot be archived.
 *
 * Authorization (permissions, project visibility) is the CALLER's job, as in the existing
 * PostgreSQL service (`modules/documents/attachments.ts`). Org isolation is structural:
 * everything is addressed under `orgs/{actor.organizationId}`.
 */
export type AttachmentActor = { id: string; organizationId: string };

export type StoreAttachmentInput = {
  entityType: string;
  entityId: string;
  projectId?: string | null;
  category: string;
  description?: string | null;
  fileName: string;
  bytes: Uint8Array;
  /** Same key on a repeated submit returns the first attachment instead of storing twice. */
  idempotencyKey?: string;
  capture?: { latitude?: number; longitude?: number; accuracyM?: number; capturedAt?: Date } | null;
  /** Batch 3 (additive): caller-chosen id (UUID — download routes and access checks expect UUIDs). */
  id?: string;
  /** Batch 3 (additive): version chain (new version of an earlier file). */
  version?: number;
  previousVersionId?: string | null;
  /** Batch 3 (additive): full audit entry (action + human summary) instead of the minimal one. */
  audit?: { action: string; summary: string } | null;
};

export type AttachmentRecord = {
  id: string;
  entityType: string;
  entityId: string;
  projectId: string | null;
  category: string;
  description: string | null;
  fileName: string;
  mimeType: AllowedMime;
  sizeBytes: number;
  sha256: string;
  storagePath: string;
  locked: boolean;
  uploadedById: string;
  createdAt: Date | null;
};

export class AttachmentError extends Error {
  constructor(
    readonly code: "TOO_LARGE" | "EMPTY" | "TYPE_NOT_ALLOWED" | "NOT_FOUND" | "NOT_UPLOADED" | "INTEGRITY" | "LOCKED" | "INVALID",
    message: string,
  ) {
    super(message);
    this.name = "AttachmentError";
  }
}

const ENTITY = /^[a-z][a-z0-9_]{1,40}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CATEGORY = /^[A-Za-z0-9_]{1,40}$/;

/** Same limit and env var as the PostgreSQL service (Vercel request bodies max ≈ 4.5 MB). */
export function attachmentLimitBytes(): number {
  const mb = Number(process.env.MAX_UPLOAD_MB || 4);
  return Math.max(1, Math.min(50, Number.isFinite(mb) ? mb : 4)) * 1024 * 1024;
}

function toRecord(id: string, d: DocumentData): AttachmentRecord {
  return {
    id,
    entityType: d.entityType,
    entityId: d.entityId,
    projectId: d.projectId ?? null,
    category: d.category,
    description: d.description ?? null,
    fileName: d.fileName,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    sha256: d.sha256,
    storagePath: d.storagePath,
    locked: d.locked === true,
    uploadedById: d.uploadedById,
    createdAt: d.createdAt instanceof Timestamp ? d.createdAt.toDate() : null,
  };
}

function audit(tx: Transaction, actor: AttachmentActor, action: string, entityId: string, metadata: Record<string, unknown>, extra: { summary?: string | null; projectId?: string | null } = {}) {
  const ref = adminDb().collection(colPath(actor.organizationId, COL.auditLog)).doc();
  // organizationId / createdAt / summary / projectId (Batch 3, additive) make these entries show in activity timelines.
  tx.create(ref, { organizationId: actor.organizationId, actorId: actor.id, action, entityType: "attachment", entityId, projectId: extra.projectId ?? null, summary: extra.summary ?? null, metadata, at: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp() });
}

export async function storeAttachment(actor: AttachmentActor, input: StoreAttachmentInput): Promise<AttachmentRecord> {
  if (!ENTITY.test(input.entityType) || !ID.test(input.entityId) || !CATEGORY.test(input.category)) {
    throw new AttachmentError("INVALID", "Invalid attachment target");
  }
  if (input.projectId && !ID.test(input.projectId)) throw new AttachmentError("INVALID", "Invalid project");
  if (input.idempotencyKey && !ID.test(input.idempotencyKey)) throw new AttachmentError("INVALID", "Invalid idempotency key");
  const bytes = input.bytes;
  if (bytes.length === 0) throw new AttachmentError("EMPTY", "The file is empty");
  if (bytes.length > attachmentLimitBytes()) throw new AttachmentError("TOO_LARGE", `The file is larger than ${attachmentLimitBytes() / 1024 / 1024} MB`);
  const mime = sniffMime(bytes, input.fileName);
  if (!mime) throw new AttachmentError("TYPE_NOT_ALLOWED", `Allowed types: ${Object.values(ALLOWED_TYPES).map((t) => t.label).join(", ")}`);

  const db = adminDb();
  const orgId = actor.organizationId;
  const idemRef = input.idempotencyKey ? db.doc(docPath(orgId, COL.idempotency, `attachment_${input.idempotencyKey}`)) : null;
  if (idemRef) {
    // Fast path for a repeated submit (re-checked inside the transaction below).
    const prior = await idemRef.get();
    if (prior.exists) return getAttachment(actor, prior.get("resultId"));
  }

  if (input.id && !ID.test(input.id)) throw new AttachmentError("INVALID", "Invalid attachment id");
  const ref = input.id ? db.collection(colPath(orgId, COL.attachments)).doc(input.id) : db.collection(colPath(orgId, COL.attachments)).doc();
  const fileName = safeFileName(input.fileName, mime);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storagePath = attachmentObjectPath(orgId, input.entityType, input.entityId, ref.id);
  const object = adminBucket().file(storagePath);

  await object.save(Buffer.from(bytes), {
    resumable: false,
    contentType: mime,
    preconditionOpts: { ifGenerationMatch: 0 },
    metadata: {
      contentDisposition: `attachment; filename="${fileName}"`,
      cacheControl: "private, max-age=0, no-store",
      metadata: { orgId, attachmentId: ref.id, sha256 },
    },
  });

  try {
    const resultId = await commitAttachmentRecord(actor, {
      id: ref.id,
      entityType: input.entityType,
      entityId: input.entityId,
      projectId: input.projectId ?? null,
      category: input.category,
      description: input.description ?? null,
      fileName,
      mimeType: mime,
      sizeBytes: bytes.length,
      sha256,
      storagePath,
      version: input.version ?? 1,
      previousVersionId: input.previousVersionId ?? null,
      capture: input.capture ?? null,
      audit: input.audit ?? null,
      idempotencyKey: input.idempotencyKey,
    });
    if (resultId !== ref.id) {
      // A concurrent identical submit won; drop our duplicate bytes.
      await object.delete({ ignoreNotFound: true }).catch(() => {});
      return getAttachment(actor, resultId);
    }
  } catch (err) {
    await object.delete({ ignoreNotFound: true }).catch(() => {});
    throw err;
  }
  return getAttachment(actor, ref.id);
}

export type CommitAttachmentInput = {
  id: string;
  entityType: string;
  entityId: string;
  projectId: string | null;
  category: string;
  description: string | null;
  fileName: string;
  mimeType: AllowedMime;
  sizeBytes: number;
  sha256: string;
  storagePath: string;
  version: number;
  previousVersionId: string | null;
  capture: StoreAttachmentInput["capture"];
  audit: StoreAttachmentInput["audit"];
  idempotencyKey?: string;
  /** Direct-upload session to mark COMPLETED in the same transaction (Batch 5). */
  sessionRef?: DocumentReference;
};

/**
 * The metadata half of an upload: ONE transaction creates the attachment, the audit entry, the
 * idempotency marker, flags the replaced version `superseded` and completes the upload session.
 * The bytes are already in Storage (validated by the caller). Returns the attachment id (the existing
 * one when an identical submit / session already won).
 */
export async function commitAttachmentRecord(actor: AttachmentActor, input: CommitAttachmentInput): Promise<string> {
  const db = adminDb();
  const orgId = actor.organizationId;
  const ref = db.collection(colPath(orgId, COL.attachments)).doc(input.id);
  const idemRef = input.idempotencyKey ? db.doc(docPath(orgId, COL.idempotency, `attachment_${input.idempotencyKey}`)) : null;
  const c = input.capture;
  const data = {
    entityType: input.entityType,
    entityId: input.entityId,
    projectId: input.projectId,
    category: input.category,
    description: input.description?.trim() || null,
    fileName: input.fileName,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    sha256: input.sha256,
    storagePath: input.storagePath,
    version: input.version,
    previousVersionId: input.previousVersionId,
    locked: false,
    deleted: false,
    /** Only the newest version of a file is listed: older ones are flagged here (indexed, no scan). */
    superseded: false,
    verificationStatus: "PENDING",
    // GPS stays a double: it is a measurement, not money / quantity.
    capture: c ? { latitude: c.latitude ?? null, longitude: c.longitude ?? null, accuracyM: c.accuracyM ?? null, capturedAt: c.capturedAt ? Timestamp.fromDate(c.capturedAt) : null } : null,
    uploadedById: actor.id,
    createdAt: FieldValue.serverTimestamp(),
  };
  return db.runTransaction(async (tx) => {
    // Reads first (Firestore rule), then writes.
    const [prior, session] = await Promise.all([idemRef ? tx.get(idemRef) : null, input.sessionRef ? tx.get(input.sessionRef) : null]);
    if (prior?.exists) return prior.get("resultId") as string;
    if (session && session.get("status") === "COMPLETED") return session.get("attachmentId") as string;
    if (session && session.get("status") !== "OPEN") throw new AttachmentError("INVALID", "This upload was cancelled or has expired. Please upload the file again.");
    if (idemRef) tx.create(idemRef, { kind: "attachment", resultId: input.id, actorId: actor.id, at: FieldValue.serverTimestamp() });
    tx.create(ref, data);
    if (input.previousVersionId) tx.update(db.doc(docPath(orgId, COL.attachments, input.previousVersionId)), { superseded: true });
    if (input.sessionRef) tx.update(input.sessionRef, { status: "COMPLETED", attachmentId: input.id, completedAt: FieldValue.serverTimestamp() });
    audit(tx, actor, input.audit?.action ?? "attachment.upload", input.id, { entityType: input.entityType, entityId: input.entityId, sha256: input.sha256, sizeBytes: input.sizeBytes }, { summary: input.audit?.summary ?? null, projectId: input.projectId });
    return input.id;
  });
}

export async function getAttachment(actor: AttachmentActor, attachmentId: string): Promise<AttachmentRecord> {
  if (!ID.test(attachmentId)) throw new AttachmentError("NOT_FOUND", "File not found");
  const snap = await adminDb().doc(docPath(actor.organizationId, COL.attachments, attachmentId)).get();
  if (!snap.exists || snap.get("deleted") === true) throw new AttachmentError("NOT_FOUND", "File not found");
  return toRecord(snap.id, snap.data()!);
}

/** Live files of one record, newest first. One indexed query; metadata only (no bytes). */
export async function listAttachments(actor: AttachmentActor, entityType: string, entityId: string, limit = 50): Promise<AttachmentRecord[]> {
  if (!ENTITY.test(entityType) || !ID.test(entityId)) return [];
  const snap = await adminDb()
    .collection(colPath(actor.organizationId, COL.attachments))
    .where("entityType", "==", entityType)
    .where("entityId", "==", entityId)
    .where("deleted", "==", false)
    .orderBy("createdAt", "desc")
    .limit(Math.min(Math.max(1, limit), 200))
    .get();
  return snap.docs.map((d) => toRecord(d.id, d.data()));
}

/** Downloads the bytes and verifies the stored SHA-256 (tampering / corruption check). */
export async function readAttachmentBytes(actor: AttachmentActor, attachmentId: string): Promise<{ record: AttachmentRecord; bytes: Buffer }> {
  const record = await getAttachment(actor, attachmentId);
  const [bytes] = await adminBucket().file(record.storagePath).download();
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== record.sha256) throw new AttachmentError("INTEGRITY", "The stored file failed its integrity check");
  return { record, bytes };
}

/**
 * Short-lived (default 5 min, max 15) V4 signed URL so the browser downloads directly from
 * the Mumbai bucket instead of through a serverless function. Call only after an access check.
 * Needs a service-account credential (not available on the emulator).
 */
export async function signedDownloadUrl(actor: AttachmentActor, attachmentId: string, ttlSeconds = 300, inline = false): Promise<string> {
  const record = await getAttachment(actor, attachmentId);
  const ttl = Math.min(Math.max(30, ttlSeconds), 900);
  const [url] = await adminBucket()
    .file(record.storagePath)
    .getSignedUrl({ version: "v4", action: "read", expires: Date.now() + ttl * 1000, responseType: record.mimeType, responseDisposition: `${inline ? "inline" : "attachment"}; filename="${record.fileName}"` });
  return url;
}

/** Marks a file archived (bytes are kept). Refused for locked files. */
export async function archiveAttachment(actor: AttachmentActor, attachmentId: string, reason: string): Promise<void> {
  const why = reason.trim();
  if (why.length < 3) throw new AttachmentError("INVALID", "A reason is required");
  if (!ID.test(attachmentId)) throw new AttachmentError("NOT_FOUND", "File not found");
  const ref = adminDb().doc(docPath(actor.organizationId, COL.attachments, attachmentId));
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("deleted") === true) throw new AttachmentError("NOT_FOUND", "File not found");
    if (snap.get("locked") === true) throw new AttachmentError("LOCKED", "This file is proof on a finalized record and cannot be removed");
    tx.update(ref, { deleted: true, deletedById: actor.id, deletedAt: FieldValue.serverTimestamp(), deleteReason: why });
    audit(tx, actor, "attachment.archive", attachmentId, { reason: why });
  });
}

/**
 * Locks files so they can no longer be archived — called inside the posting transaction of
 * a receipt / challan (Batch 2+). Takes the caller's transaction so it commits atomically.
 */
export function lockAttachmentsInTx(tx: Transaction, orgId: string, attachmentIds: string[]): void {
  for (const id of attachmentIds) tx.update(adminDb().doc(docPath(orgId, COL.attachments, id)), { locked: true });
}
