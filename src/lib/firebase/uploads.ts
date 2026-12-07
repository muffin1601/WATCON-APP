import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { FieldValue, Timestamp, type DocumentData } from "firebase-admin/firestore";
import { directUploadMaxBytes, maxUploadBytes } from "@/lib/storage";
import { ALLOWED_TYPES, safeFileName, sniffMime, type AllowedMime } from "@/lib/storage/sniff";
import { adminBucket, adminDb, firebaseConfig } from "./admin";
import { AttachmentError, commitAttachmentRecord, getAttachment, type AttachmentActor, type AttachmentRecord, type StoreAttachmentInput } from "./attachments";
import { COL, attachmentObjectPath, docPath } from "./paths";

/**
 * Direct-to-Cloud-Storage uploads (Batch 5).
 *
 *   1. openUploadSession  — the server has already authorised the caller for the record; it records
 *      WHAT is about to be uploaded (record, category, name, size, version chain) in an OPEN session
 *      and returns a target: a V4 signed PUT URL (production) or the app's own PUT route (proxy).
 *   2. the browser sends the bytes (XHR → progress, retries). Direct mode never touches a function.
 *   3. finalizeUpload     — the server checks the object really exists, has the declared size, sniffs
 *      its real type from the bytes, hashes it, then creates the attachment metadata + audit entry and
 *      completes the session in ONE transaction. Only then does the file exist for the app.
 *
 * Safety properties
 *  - The object path is the final path (server-generated: org / entity / pre-assigned attachment id).
 *    An object without metadata is never readable (every read goes through the metadata doc) → an
 *    unvalidated or abandoned upload is invisible, and is removed by the maintenance function.
 *  - The signed URL pins Content-Type, a 1..max byte range and `x-goog-if-generation-match: 0`
 *    (write-once: the URL cannot be reused to replace the object after validation).
 *  - A file that fails validation is deleted at once and the session is REJECTED.
 *  - finalizeUpload is idempotent: retrying after a network failure returns the same attachment.
 */

export type UploadSpec = {
  /** Pre-assigned attachment id (UUID). */
  id: string;
  entityType: string;
  entityId: string;
  projectId: string | null;
  category: string;
  fileName: string;
  sizeBytes: number;
  /** MIME type claimed by the browser — only used to pin the signed request; the real type is sniffed. */
  declaredType: string;
  description: string | null;
  capture: StoreAttachmentInput["capture"];
  version: number;
  previousVersionId: string | null;
  audit: StoreAttachmentInput["audit"];
};

export type UploadTarget = {
  sessionId: string;
  attachmentId: string;
  /** `direct` = signed URL to Cloud Storage; `proxy` = PUT to this app (4 MB, used where signing is unavailable). */
  mode: "direct" | "proxy";
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
  maxBytes: number;
};

const ENTITY = /^[a-z][a-z0-9_]{1,40}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CATEGORY = /^[A-Za-z0-9_]{1,40}$/;
const EXTENSIONS = new Set<string>([...Object.values(ALLOWED_TYPES).map((t) => t.ext), "jpeg"]);
/** A signed URL (and so an OPEN session) lives this long — enough for 25 MB on a weak mobile link. */
const SESSION_TTL_MS = 30 * 60 * 1000;

const sessionRef = (orgId: string, id: string) => adminDb().doc(docPath(orgId, COL.uploadSessions, id));

/** True when this deployment can hand out signed URLs (real credentials, not the emulator). */
export function directUploadsAvailable(): boolean {
  return !firebaseConfig().emulators && process.env.DIRECT_UPLOADS !== "0";
}

/** The size limit that applies to the mode this deployment uses (shown in the upload dialog). */
export function uploadLimitBytes(): number {
  return directUploadsAvailable() ? directUploadMaxBytes() : Math.min(maxUploadBytes(), 4 * 1024 * 1024);
}

/** Fast feedback before any byte moves: extension or claimed type must be one we accept. The bytes decide later. */
export function declaredTypeAllowed(fileName: string, declaredType: string): boolean {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return declaredType in ALLOWED_TYPES || EXTENSIONS.has(ext);
}

export async function openUploadSession(actor: AttachmentActor, spec: UploadSpec, origin: string): Promise<UploadTarget> {
  if (!ENTITY.test(spec.entityType) || !ID.test(spec.entityId) || !CATEGORY.test(spec.category) || !ID.test(spec.id)) throw new AttachmentError("INVALID", "Invalid attachment target");
  if (spec.projectId && !ID.test(spec.projectId)) throw new AttachmentError("INVALID", "Invalid project");
  if (!Number.isInteger(spec.sizeBytes) || spec.sizeBytes <= 0) throw new AttachmentError("EMPTY", "The file is empty");
  const max = uploadLimitBytes();
  if (spec.sizeBytes > max) throw new AttachmentError("TOO_LARGE", `The file is larger than ${Math.round(max / 1048576)} MB`);
  if (!declaredTypeAllowed(spec.fileName, spec.declaredType)) throw new AttachmentError("TYPE_NOT_ALLOWED", `Allowed types: ${Object.values(ALLOWED_TYPES).map((t) => t.label).join(", ")}`);

  const orgId = actor.organizationId;
  const sessionId = randomUUID();
  const storagePath = attachmentObjectPath(orgId, spec.entityType, spec.entityId, spec.id);
  const expires = Date.now() + SESSION_TTL_MS;
  const declaredType = spec.declaredType || "application/octet-stream";
  const mode: "direct" | "proxy" = directUploadsAvailable() ? "direct" : "proxy";
  const headers: Record<string, string> = { "Content-Type": declaredType };
  let url = `${origin}/api/attachments/uploads/${sessionId}`;
  if (mode === "direct") {
    const extensionHeaders = { "x-goog-content-length-range": `1,${max}`, "x-goog-if-generation-match": "0" };
    const [signed] = await adminBucket().file(storagePath).getSignedUrl({ version: "v4", action: "write", expires, contentType: declaredType, extensionHeaders });
    url = signed;
    Object.assign(headers, extensionHeaders);
  }
  await sessionRef(orgId, sessionId).create({
    status: "OPEN",
    mode,
    actorId: actor.id,
    attachmentId: spec.id,
    entityType: spec.entityType,
    entityId: spec.entityId,
    projectId: spec.projectId,
    category: spec.category,
    fileName: spec.fileName,
    sizeBytes: spec.sizeBytes,
    declaredType,
    storagePath,
    commit: {
      description: spec.description,
      version: spec.version,
      previousVersionId: spec.previousVersionId,
      capture: spec.capture ? { latitude: spec.capture.latitude ?? null, longitude: spec.capture.longitude ?? null, accuracyM: spec.capture.accuracyM ?? null, capturedAt: spec.capture.capturedAt ? Timestamp.fromDate(spec.capture.capturedAt) : null } : null,
      audit: spec.audit ?? null,
    },
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(expires),
  });
  return { sessionId, attachmentId: spec.id, mode, url, method: "PUT", headers, expiresAt: new Date(expires).toISOString(), maxBytes: max };
}

async function loadSession(actor: AttachmentActor, sessionId: string): Promise<DocumentData & { id: string }> {
  if (!ID.test(sessionId)) throw new AttachmentError("NOT_FOUND", "Upload not found");
  const snap = await sessionRef(actor.organizationId, sessionId).get();
  // Another user's session id answers exactly like an unknown one.
  if (!snap.exists || snap.get("actorId") !== actor.id) throw new AttachmentError("NOT_FOUND", "Upload not found");
  return { ...snap.data()!, id: snap.id };
}

/** Proxy mode: the server writes the bytes the browser PUT to the app (write-once, idempotent on retry). */
export async function receiveUploadBytes(actor: AttachmentActor, sessionId: string, bytes: Uint8Array): Promise<void> {
  const s = await loadSession(actor, sessionId);
  if (s.status !== "OPEN" || s.mode !== "proxy" || (s.expiresAt as Timestamp).toMillis() < Date.now()) throw new AttachmentError("INVALID", "This upload is no longer open. Please start it again.");
  if (bytes.length !== s.sizeBytes) throw new AttachmentError("INVALID", "The file size changed during upload. Please try again.");
  if (bytes.length > uploadLimitBytes()) throw new AttachmentError("TOO_LARGE", "The file is too large");
  const object = adminBucket().file(s.storagePath);
  try {
    await object.save(Buffer.from(bytes), { resumable: false, contentType: s.declaredType, preconditionOpts: { ifGenerationMatch: 0 } });
  } catch (e) {
    // A retried PUT whose first attempt actually landed: same size ⇒ fine (finalize validates the content).
    const [exists] = await object.exists();
    if (!exists) throw e;
    const [meta] = await object.getMetadata();
    if (Number(meta.size) !== bytes.length) throw new AttachmentError("INVALID", "A different file was already uploaded for this session.");
  }
}

const HEAD_BYTES = 4096;

/** Streams the object once: byte count, SHA-256 and the first bytes for type sniffing. */
async function inspectObject(storagePath: string, limit: number): Promise<{ size: number; sha256: string; head: Uint8Array }> {
  const hash = createHash("sha256");
  const head = Buffer.alloc(HEAD_BYTES);
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = adminBucket().file(storagePath).createReadStream({ validation: false });
    stream.on("data", (chunk: Buffer) => {
      if (size < HEAD_BYTES) chunk.copy(head, size, 0, Math.min(chunk.length, HEAD_BYTES - size));
      size += chunk.length;
      if (size > limit) {
        stream.destroy(new AttachmentError("TOO_LARGE", "The file is too large"));
        return;
      }
      hash.update(chunk);
    });
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  return { size, sha256: hash.digest("hex"), head: head.subarray(0, Math.min(size, HEAD_BYTES)) };
}

async function reject(actor: AttachmentActor, sessionId: string, storagePath: string, reason: string, deleteObject: boolean) {
  if (deleteObject) await adminBucket().file(storagePath).delete({ ignoreNotFound: true }).catch(() => {});
  await sessionRef(actor.organizationId, sessionId).update({ status: "REJECTED", rejectReason: reason, rejectedAt: FieldValue.serverTimestamp() }).catch(() => {});
}

/**
 * Validates the uploaded object and turns it into an attachment. `beforeCommit` lets the module
 * re-check authorisation and version-chain rules AFTER the bytes arrived and BEFORE metadata exists.
 */
export async function finalizeUpload(actor: AttachmentActor, sessionId: string, beforeCommit?: (s: { entityType: string; entityId: string; previousVersionId: string | null }) => Promise<void>): Promise<AttachmentRecord> {
  const s = await loadSession(actor, sessionId);
  if (s.status === "COMPLETED") return getAttachment(actor, s.attachmentId);
  if (s.status !== "OPEN") throw new AttachmentError("INVALID", "This upload was cancelled or has expired. Please upload the file again.");
  // Late finalize is fine up to a short grace period; the signed URL itself has already expired.
  if ((s.expiresAt as Timestamp).toMillis() + 5 * 60 * 1000 < Date.now()) throw new AttachmentError("INVALID", "This upload has expired. Please upload the file again.");

  const object = adminBucket().file(s.storagePath);
  const [exists] = await object.exists();
  if (!exists) throw new AttachmentError("NOT_UPLOADED", "The file did not reach storage. Please retry the upload.");

  const limit = uploadLimitBytes();
  let inspected: Awaited<ReturnType<typeof inspectObject>>;
  try {
    inspected = await inspectObject(s.storagePath, limit);
  } catch (e) {
    if (e instanceof AttachmentError && e.code === "TOO_LARGE") {
      await reject(actor, sessionId, s.storagePath, "too large", true);
      throw new AttachmentError("TOO_LARGE", `The file is larger than ${Math.round(limit / 1048576)} MB`);
    }
    throw e;
  }
  if (inspected.size === 0) {
    await reject(actor, sessionId, s.storagePath, "empty", true);
    throw new AttachmentError("EMPTY", "The file is empty");
  }
  if (inspected.size !== s.sizeBytes) {
    // Truncated or substituted: never accept something other than what was announced.
    await reject(actor, sessionId, s.storagePath, `size ${inspected.size} ≠ declared ${s.sizeBytes}`, true);
    throw new AttachmentError("INVALID", "The uploaded file is incomplete. Please upload it again.");
  }
  const mime: AllowedMime | null = sniffMime(inspected.head, s.fileName);
  if (!mime) {
    await reject(actor, sessionId, s.storagePath, "type not allowed", true);
    throw new AttachmentError("TYPE_NOT_ALLOWED", `Allowed types: ${Object.values(ALLOWED_TYPES).map((t) => t.label).join(", ")}`);
  }

  const commit = s.commit as { description: string | null; version: number; previousVersionId: string | null; capture: { latitude: number | null; longitude: number | null; accuracyM: number | null; capturedAt: Timestamp | null } | null; audit: { action: string; summary: string } | null };
  if (beforeCommit) await beforeCommit({ entityType: s.entityType, entityId: s.entityId, previousVersionId: commit.previousVersionId });

  const fileName = safeFileName(s.fileName, mime);
  await object.setMetadata({
    contentType: mime,
    contentDisposition: `attachment; filename="${fileName}"`,
    cacheControl: "private, max-age=0, no-store",
    metadata: { orgId: actor.organizationId, attachmentId: s.attachmentId, sha256: inspected.sha256 },
  });
  const cap = commit.capture;
  const id = await commitAttachmentRecord(actor, {
    id: s.attachmentId,
    entityType: s.entityType,
    entityId: s.entityId,
    projectId: s.projectId ?? null,
    category: s.category,
    description: commit.description,
    fileName,
    mimeType: mime,
    sizeBytes: inspected.size,
    sha256: inspected.sha256,
    storagePath: s.storagePath,
    version: commit.version,
    previousVersionId: commit.previousVersionId,
    capture: cap ? { latitude: cap.latitude ?? undefined, longitude: cap.longitude ?? undefined, accuracyM: cap.accuracyM ?? undefined, capturedAt: cap.capturedAt?.toDate() } : null,
    audit: commit.audit,
    // One newer version per replaced file, even when two people replace it at the same moment.
    idempotencyKey: commit.previousVersionId ? `replace_${commit.previousVersionId}` : undefined,
    sessionRef: sessionRef(actor.organizationId, sessionId),
  });
  if (id !== s.attachmentId) {
    // Lost a replace race: our object is a duplicate version nobody references.
    await object.delete({ ignoreNotFound: true }).catch(() => {});
    await sessionRef(actor.organizationId, sessionId).update({ status: "REJECTED", rejectReason: "superseded by a concurrent upload" }).catch(() => {});
    throw new AttachmentError("INVALID", "A newer version of this file already exists. Reload and replace the latest version.");
  }
  return getAttachment(actor, id);
}

/** Cancels an OPEN session and removes any partial object (called when the browser gives up). */
export async function cancelUpload(actor: AttachmentActor, sessionId: string): Promise<void> {
  const s = await loadSession(actor, sessionId);
  if (s.status !== "OPEN") return;
  await reject(actor, sessionId, s.storagePath, "cancelled by user", true);
}

/**
 * Mandatory-proof check: the metadata must be backed by a real object of the recorded size, stored at the
 * path of THIS record (so a file cannot be attached to the wrong document). Returns the ids that fail.
 */
export async function findBrokenAttachments(orgId: string, records: { id: string; entityType: string; entityId: string; sizeBytes?: number }[]): Promise<string[]> {
  if (!records.length) return [];
  const snaps = await adminDb().getAll(...records.map((r) => adminDb().doc(docPath(orgId, COL.attachments, r.id))));
  const bucket = adminBucket();
  const broken: string[] = [];
  await Promise.all(
    snaps.map(async (snap, i) => {
      const r = records[i]!;
      const expectedPath = attachmentObjectPath(orgId, r.entityType, r.entityId, r.id);
      if (!snap.exists || snap.get("deleted") === true || snap.get("entityType") !== r.entityType || snap.get("entityId") !== r.entityId || snap.get("storagePath") !== expectedPath) {
        broken.push(r.id);
        return;
      }
      try {
        const [meta] = await bucket.file(expectedPath).getMetadata();
        if (Number(meta.size) !== snap.get("sizeBytes") || meta.metadata?.sha256 !== snap.get("sha256")) broken.push(r.id);
      } catch {
        broken.push(r.id);
      }
    }),
  );
  return broken;
}

