// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of attachments.
import type { z } from "zod";
import { type Actor } from "@/lib/permissions/definitions";
import type { metaSchema } from "./attachments.shared";
export type UploadInput = z.input<typeof metaSchema> & {
    fileName: string;
    bytes: Uint8Array;
};
export type AttachmentView = {
    id: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    category: string;
    description: string | null;
    version: number;
    verificationStatus: "PENDING" | "VERIFIED" | "REJECTED";
    locked?: boolean;
    verificationNote: string | null;
    verifiedBy: string | null;
    verifiedAt: string | null;
    uploadedBy: string;
    uploadedById: string;
    createdAt: string;
    sha256: string;
    hasLocation: boolean;
    latitude: string | null;
    longitude: string | null;
    history: {
        id: string;
        version: number;
        fileName: string;
        createdAt: string;
        uploadedBy: string;
    }[];
};

export interface Api {
  uploadAttachment(actor: Actor, input: UploadInput): Promise<{
    id: string;
    version: number;
    fileName: string;
}>;
  listAttachments(actor: Actor, entityType: string, entityId: string): Promise<{
    items: AttachmentView[];
    canUpload: boolean;
    canVerify: boolean;
    canDelete: boolean;
    locked: boolean;
    enforceSegregation: boolean;
    maxUploadMb: number;
}>;
  readAttachment(actor: Actor, id: string): Promise<{
    bytes: Buffer<ArrayBufferLike>;
    fileName: string;
    mimeType: string;
}>;
  verifyAttachment(actor: Actor, id: string, input: unknown): Promise<void>;
  deleteAttachment(actor: Actor, id: string, input: unknown): Promise<void>;
  listProjectDocuments(actor: Actor, projectId: string, opts: {
    category?: string;
    page?: number;
}): Promise<{
    total: number;
    page: number;
    pageSize: number;
    rows: {
        id: string;
        fileName: string;
        mimeType: string;
        sizeBytes: number;
        category: string;
        entityType: string;
        entityId: string;
        verificationStatus: "PENDING" | "VERIFIED" | "REJECTED";
        uploadedBy: string;
        createdAt: string;
        version: number;
    }[];
}>;
}
