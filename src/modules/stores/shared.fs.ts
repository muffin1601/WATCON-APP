import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { ValidationError } from "@/lib/errors";
import { usersById } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { col, toDate, toDateReq } from "@/lib/firebase/store";
import type { PmDelta } from "@/modules/commercial/core.fs";
import type { ProofFile } from "./proof-rules";

/** Shared helpers for the Firestore stores services (receipts, challans, site issue). */

export type Doc = DocumentData & { id: string };

/** Live (non-archived) attachment files of a record as proof files. Inside a transaction they are read (locked). */
export async function proofFiles(tx: Transaction | null, orgId: string, entityType: string, entityId: string): Promise<ProofFile[]> {
  const q = col(orgId, COL.attachments).where("entityType", "==", entityType).where("entityId", "==", entityId).where("deleted", "==", false);
  const snap = tx ? await tx.get(q) : await q.get();
  return snap.docs.map((d) => ({ id: d.id, category: d.get("category") as string, mimeType: d.get("mimeType") as string, fileName: d.get("fileName") as string }));
}

/** Merges projectMaterial deltas (stock engine flows + document counters) per `${projectId}__${itemBrandId}`. */
export function mergeDeltas(...maps: Map<string, PmDelta>[]): Map<string, PmDelta> {
  const out = new Map<string, PmDelta>();
  const addRec = (a: Record<string, number> | undefined, b: Record<string, number> | undefined) => {
    const r = { ...(a ?? {}) };
    for (const [k, v] of Object.entries(b ?? {})) r[k] = (r[k] ?? 0) + (v ?? 0);
    return r;
  };
  for (const m of maps) {
    for (const [k, d] of m) {
      const cur = out.get(k) ?? {};
      out.set(k, {
        site: addRec(cur.site, d.site),
        offsiteClientDelivery: (cur.offsiteClientDelivery ?? 0) + (d.offsiteClientDelivery ?? 0),
        challan: addRec(cur.challan as Record<string, number>, d.challan as Record<string, number>),
        traced: addRec(cur.traced, d.traced),
        grnDamagedRejected: (cur.grnDamagedRejected ?? 0) + (d.grnDamagedRejected ?? 0),
      });
    }
  }
  return out;
}

/** Adds one delta into a map. */
export function addDelta(map: Map<string, PmDelta>, projectId: string, itemBrandId: string, d: PmDelta) {
  const merged = mergeDeltas(map, new Map([[`${projectId}__${itemBrandId}`, d]]));
  map.clear();
  for (const [k, v] of merged) map.set(k, v);
}

/** `(id) → {id, fullName}` lookup. */
export async function userRefs(orgId: string) {
  const users = await usersById(orgId);
  return (id: string | null | undefined) => {
    const u = id ? users.get(id) : undefined;
    return u ? { id: u.id, fullName: u.fullName } : null;
  };
}

export const dateOf = (v: unknown) => toDate(v);
export const dateReq = (v: unknown) => toDateReq(v);

/**
 * Mandatory-proof verification against Cloud Storage (Batch 5). Metadata alone is not proof: each live file
 * must be backed by an intact object stored under THIS record (see findBrokenAttachments). Runs before the
 * posting transaction (Storage cannot be read inside a Firestore transaction); the transaction then re-reads
 * the metadata, so a file archived in between still blocks the post.
 */
export async function assertProofStored(orgId: string, entityType: string, entityId: string, files: ProofFile[]): Promise<void> {
  if (!files.length) return;
  const { brokenProofFilesFs } = await import("@/modules/documents/attachments.fs");
  const bad = await brokenProofFilesFs(orgId, entityType, entityId, files);
  if (bad.length) throw new ValidationError(`Proof ${bad.length > 1 ? "files" : "file"} could not be verified in storage: ${bad.join(", ")}. Remove ${bad.length > 1 ? "them" : "it"} and upload again.`, { proof: "Proof file not found in storage." });
}
