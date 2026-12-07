import "server-only";

/**
 * Evidence / attachments (private Cloud Storage via lib/firebase/attachments.ts; see attachments.fs.ts).
 * Firestore callers store proofs with `storeEvidenceFs` + `lockAttachmentsInTx`.
 */
export * from "./attachments.fs";
export type { UploadInput, AttachmentView } from "./attachments.types";
