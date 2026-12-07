import "server-only";
import { adminBucket } from "./admin";
import { AttachmentError, readAttachmentBytes, type AttachmentActor } from "./attachments";
import { thumbObjectPath } from "./paths";

/**
 * Image thumbnails (product pictures, receipt photos, document previews).
 *
 * A list of 20 receipt photos used to download 20 full camera images (3-8 MB each). Now the list asks
 * for `/api/attachments/{id}/thumb`: a ~10-25 KB WebP generated once from the integrity-checked
 * original, cached next to it in the private bucket (`orgs/{org}/thumbs/{id}.webp`) and cached in the
 * user's browser (`private`, immutable per attachment id — files are never edited, only versioned).
 *
 * Derived data: deleting a thumbnail only costs one regeneration. Authorisation is the caller's job
 * (same access check as the original file).
 */
const THUMBNAIL_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_SOURCE_BYTES = 30 * 1024 * 1024;
export const THUMB_SIZE = 360;

const inFlight = new Map<string, Promise<Buffer>>();

export function isThumbnailable(mimeType: string): boolean {
  return THUMBNAIL_TYPES.has(mimeType);
}

export async function attachmentThumbnail(actor: AttachmentActor, attachmentId: string): Promise<{ bytes: Buffer; sha256: string }> {
  const key = `${actor.organizationId}/${attachmentId}`;
  // sha256 is part of the cache key so the browser never shows a stale picture for a replaced file.
  const { getAttachment } = await import("./attachments");
  const record = await getAttachment(actor, attachmentId);
  if (!isThumbnailable(record.mimeType)) throw new AttachmentError("INVALID", "No preview for this file type");
  const path = thumbObjectPath(actor.organizationId, attachmentId);
  const object = adminBucket().file(path);
  try {
    const [cached] = await object.download();
    return { bytes: cached, sha256: record.sha256 };
  } catch {
    /* not generated yet */
  }
  if (record.sizeBytes > MAX_SOURCE_BYTES) throw new AttachmentError("INVALID", "Image too large for a preview");
  let pending = inFlight.get(key);
  if (!pending) {
    pending = (async () => {
      const { bytes } = await readAttachmentBytes(actor, attachmentId);
      const sharp = (await import("sharp")).default;
      const out = await sharp(bytes, { failOn: "none" }).rotate().resize(THUMB_SIZE, THUMB_SIZE, { fit: "inside", withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();
      await object.save(out, { resumable: false, contentType: "image/webp", preconditionOpts: { ifGenerationMatch: 0 }, metadata: { cacheControl: "private, max-age=0, no-store" } }).catch(() => {
        /* another instance generated it first — identical content */
      });
      return out;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return { bytes: await pending, sha256: record.sha256 };
}
