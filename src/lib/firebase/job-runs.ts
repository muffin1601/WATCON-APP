import "server-only";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { adminDb } from "./admin";
import { COL, docPath } from "./paths";

/**
 * Idempotent background jobs (Batch 5).
 *
 * Cloud Scheduler / Cloud Functions retry on failure and can deliver twice. Every run is therefore keyed by
 * `{job}__{period}` (e.g. `reminders__2026-12-05`) in `orgs/{org}/jobRuns`:
 *   DONE                       → never processed again ("already-done");
 *   RUNNING, lease not expired → another instance is on it ("in-progress");
 *   FAILED, or lease expired   → this caller takes the lease and retries (attempt + 1).
 * The lease is taken in a transaction, so two simultaneous callers cannot both run. Jobs themselves must
 * also be idempotent (deterministic notification ids, upserts) because a crashed run is retried from the start.
 */
export type JobOutcome<T> = { status: "done"; result: T } | { status: "already-done" | "in-progress" };

const LEASE_MS = 10 * 60 * 1000;

export async function runJobOnce<T extends Record<string, unknown>>(orgId: string, job: string, period: string, fn: () => Promise<T>): Promise<JobOutcome<T>> {
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(job) || !/^[0-9A-Za-z-]{4,32}$/.test(period)) throw new Error("Invalid job key");
  const ref = adminDb().doc(docPath(orgId, COL.jobRuns, `${job}__${period}`));
  const taken = await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.data();
    if (d?.status === "DONE") return "already-done" as const;
    if (d?.status === "RUNNING" && (d.leaseUntil as Timestamp).toMillis() > Date.now()) return "in-progress" as const;
    const data = { job, period, status: "RUNNING", attempt: (d?.attempt ?? 0) + 1, leaseUntil: Timestamp.fromMillis(Date.now() + LEASE_MS), startedAt: FieldValue.serverTimestamp(), error: null };
    if (snap.exists) tx.update(ref, data);
    else tx.create(ref, data);
    return "run" as const;
  });
  if (taken !== "run") return { status: taken };
  try {
    const result = await fn();
    await ref.update({ status: "DONE", result, finishedAt: FieldValue.serverTimestamp(), leaseUntil: null });
    return { status: "done", result };
  } catch (e) {
    await ref.update({ status: "FAILED", error: e instanceof Error ? e.message.slice(0, 500) : "error", finishedAt: FieldValue.serverTimestamp(), leaseUntil: null }).catch(() => {});
    throw e;
  }
}

/** Today's business date in India (the app's calendar), independent of the server's time zone. */
export const todayIst = (now = Date.now()): string => new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);
