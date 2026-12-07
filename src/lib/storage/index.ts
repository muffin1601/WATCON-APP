import "server-only";

/** Attachment storage is Firebase Cloud Storage only (see `lib/firebase/attachments.ts` and `uploads.ts`); this file holds the shared upload limits. */

/** Upload limit. Vercel functions reject request bodies above 4.5 MB, hence the 4 MB default. */
export function maxUploadBytes(): number {
  const mb = Number(process.env.MAX_UPLOAD_MB || 4);
  return Math.max(1, Math.min(50, Number.isFinite(mb) ? mb : 4)) * 1024 * 1024;
}

/**
 * Limit for uploads that go straight to Cloud Storage (Firebase backend): they never pass through a
 * serverless function, so Vercel's 4.5 MB body limit does not apply. Phone photos are 3-8 MB.
 */
export function directUploadMaxBytes(): number {
  const mb = Number(process.env.MAX_DIRECT_UPLOAD_MB || 25);
  return Math.max(1, Math.min(100, Number.isFinite(mb) ? mb : 25)) * 1024 * 1024;
}
