/**
 * Storage / session housekeeping. Pure functions of (Firestore, Bucket, now) so they run identically in
 * Cloud Functions and in the emulator tests. No business rules live here: only "remove what can never be
 * used again" and "report what looks wrong". Every sweep is bounded per run and safe to repeat.
 *
 * Path convention mirrors src/lib/firebase/paths.ts (checked by tests/firebase/functions-maintenance.test.ts).
 */
import type { Firestore, Timestamp } from "firebase-admin/firestore";
import type { Bucket } from "@google-cloud/storage";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export type SweepResult = { scanned: number; changed: number; truncated: boolean };

/**
 * Upload sessions that were never completed: the browser closed, the phone lost signal, validation failed.
 * An OPEN session past its expiry (+1 h grace for a late `complete`) is closed and its half-finished
 * object removed — unless an attachment record already points at it (then the object is kept and the
 * session is just marked COMPLETED). Old finished sessions are deleted after 30 days.
 */
export async function sweepUploadSessions(db: Firestore, bucket: Bucket, now = Date.now(), maxSessions = 400): Promise<SweepResult & { objectsDeleted: number }> {
  let changed = 0;
  let objectsDeleted = 0;
  const open = await db.collectionGroup("uploadSessions").where("status", "==", "OPEN").where("expiresAt", "<", new Date(now - HOUR)).limit(maxSessions).get();
  for (const s of open.docs) {
    const orgId = s.ref.parent.parent?.id;
    if (!orgId) continue;
    const attachment = await db.doc(`orgs/${orgId}/attachments/${s.get("attachmentId")}`).get();
    if (attachment.exists) {
      await s.ref.update({ status: "COMPLETED", repairedBy: "maintenance" });
    } else {
      const deleted = await bucket.file(s.get("storagePath")).delete({ ignoreNotFound: true }).then(() => true, () => false);
      if (deleted) objectsDeleted++;
      await s.ref.update({ status: "EXPIRED", expiredAt: new Date(now) });
    }
    changed++;
  }
  const old = await db.collectionGroup("uploadSessions").where("expiresAt", "<", new Date(now - 30 * DAY)).limit(maxSessions).get();
  const batch = db.batch();
  let n = 0;
  for (const s of old.docs) {
    if (s.get("status") === "OPEN") continue;
    batch.delete(s.ref);
    n++;
  }
  if (n) await batch.commit();
  return { scanned: open.size + old.size, changed: changed + n, truncated: open.size === maxSessions || old.size === maxSessions, objectsDeleted };
}

/** Expired sign-in sessions and stale login-attempt counters (they only ever grow). */
export async function sweepAuthArtifacts(db: Firestore, now = Date.now(), max = 400): Promise<SweepResult> {
  const sessions = await db.collectionGroup("sessions").where("absoluteExpiresAt", "<", new Date(now - DAY)).limit(max).get();
  const attempts = await db.collection("rateLimits").where("updatedAt", "<", new Date(now - 2 * DAY)).limit(max).get();
  const batch = db.batch();
  for (const d of [...sessions.docs, ...attempts.docs]) batch.delete(d.ref);
  if (sessions.size + attempts.size) await batch.commit();
  return { scanned: sessions.size + attempts.size, changed: sessions.size + attempts.size, truncated: sessions.size === max || attempts.size === max };
}

/**
 * READ-ONLY: Storage objects under an attachment path whose metadata record does not exist and that are older
 * than 48 h (anything younger may be an upload in flight). Reports; deleting is a reviewed manual step.
 */
export async function reportOrphans(db: Firestore, bucket: Bucket, now = Date.now(), maxObjects = 20_000): Promise<{ scanned: number; orphans: string[]; truncated: boolean }> {
  const orphans: string[] = [];
  let scanned = 0;
  let token: string | undefined;
  do {
    const [files, next] = (await bucket.getFiles({ prefix: "orgs/", maxResults: 2000, pageToken: token, autoPaginate: false })) as unknown as [{ name: string; metadata: { timeCreated?: string } }[], { pageToken?: string } | null];
    scanned += files.length;
    const candidates = files
      .filter((f) => now - Date.parse(f.metadata.timeCreated ?? "") > 2 * DAY)
      .map((f) => ({ name: f.name, p: f.name.split("/") }))
      // orgs/{orgId}/attachments/{entityType}/{entityId}/{attachmentId}
      .filter((c) => c.p.length === 6 && c.p[2] === "attachments");
    for (let i = 0; i < candidates.length; i += 100) {
      const chunk = candidates.slice(i, i + 100);
      const snaps = await db.getAll(...chunk.map((c) => db.doc(`orgs/${c.p[1]}/attachments/${c.p[5]}`)));
      snaps.forEach((s, j) => {
        if (!s.exists) orphans.push(chunk[j]!.name);
      });
    }
    token = next?.pageToken;
  } while (token && scanned < maxObjects);
  return { scanned, orphans, truncated: !!token };
}

export type { Timestamp };
