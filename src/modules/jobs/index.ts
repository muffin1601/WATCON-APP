import "server-only";
import { adminDb } from "@/lib/firebase/admin";
import { runJobOnce, todayIst, type JobOutcome } from "@/lib/firebase/job-runs";

/**
 * Registry of background jobs the Cloud Functions scheduler may trigger (via POST /api/internal/jobs/{job}).
 * The schedule lives in Cloud Functions; the RULES live here, next to the code that owns them, so nothing is
 * implemented twice.
 */
export const JOBS: Record<"reminders" | "reconcile", (orgId: string, period: string) => Promise<Record<string, number>>> = {
  reminders: async (orgId: string, period: string) => (await import("./reminders.fs")).sendTaskReminders(orgId, period),
  reconcile: async (orgId: string, period: string) => (await import("./reconcile.fs")).runReconciliation(orgId, period),
};
export type JobName = keyof typeof JOBS;
export const isJobName = (v: string): v is JobName => v in JOBS;

export async function runJobForAllOrgs(job: JobName, period = todayIst()): Promise<Record<string, JobOutcome<Record<string, unknown>>>> {
  const orgs = await adminDb().collection("orgs").listDocuments();
  const out: Record<string, JobOutcome<Record<string, unknown>>> = {};
  for (const o of orgs) out[o.id] = await runJobOnce(o.id, job, period, () => JOBS[job](o.id, period));
  return out;
}
