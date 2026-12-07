import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/permissions/definitions";
import { listOrgDocuments as listOrgDocumentsFs } from "./workspace.fs";

const query = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  projectId: z.string().uuid().optional().catch(undefined),
  category: z.string().max(40).optional().catch(undefined),
  entityType: z.string().max(40).optional().catch(undefined),
  verification: z.enum(["PENDING", "VERIFIED", "REJECTED"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
});

/**
 * Organisation-wide document browser (latest version of each file). Project files are limited to
 * projects the actor can see; company-level files (e.g. supplier KYC) need the directory permission.
 */
export async function listOrgDocuments(actor: Actor, raw: unknown) {
  return listOrgDocumentsFs(actor, query.parse(raw ?? {}));
}
