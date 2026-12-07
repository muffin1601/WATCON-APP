/**
 * WATCON Cloud Functions — 2nd generation, Node.js 22, Mumbai (asia-south1), next to Firestore and Storage.
 *
 * Functions are for BACKGROUND work only. Everything a user waits for (saving, posting, uploading, listing)
 * runs in the Next.js server so screens pay no second network hop and no cold start; business rules are
 * implemented once, in the Next.js code, and background jobs call them through POST /api/internal/jobs/{job}.
 *
 *   attachmentMaintenance   03:30 IST  close abandoned uploads, delete their partial objects, report orphans
 *   authMaintenance         03:45 IST  delete expired sign-in sessions and stale login-attempt counters
 *   dailyReminders          08:30 IST  overdue / due-today task reminders       → app job "reminders"
 *   nightlyReconciliation   02:15 IST  stock + accounts consistency report      → app job "reconcile"
 *
 * Idempotency: every scheduled run uses a period derived from its SCHEDULE TIME, retries reuse it, and the app
 * keeps one `jobRuns/{job}__{period}` record (DONE ⇒ never repeated, lease ⇒ no concurrent run). Maintenance
 * sweeps are bounded and only remove what can never be used again, so repeating them is harmless.
 * Limits: small memory, ≤ 5 instances (no job here should ever fan out), explicit timeouts, 2 retries.
 *
 * Cloud testing: only nightlyReconciliation (read-only report) and dailyReminders (mail transport = console) are deployed;
 * the two maintenance sweeps stay undeployed until go-live.
 */
import { setGlobalOptions } from "firebase-functions/v2";
import { logger } from "firebase-functions";
import { defineSecret, defineString } from "firebase-functions/params";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { callAppJob, istDay } from "./jobs.js";
import { reportOrphans, sweepAuthArtifacts, sweepUploadSessions } from "./maintenance.js";

// Dedicated minimal runtime identity (secret accessor for the two job secrets; sweeps additionally need Firestore/Storage — grant only when deployed).
setGlobalOptions({ region: "asia-south1", maxInstances: 5, memory: "256MiB", timeoutSeconds: 120, serviceAccount: "watcon-functions@watcon-app-8779f.iam.gserviceaccount.com" });

initializeApp();

const JOB_SECRET = defineSecret("JOB_SECRET");
/** Vercel Deployment Protection automation bypass — only while the app runs as a protected Preview. */
const PROTECTION_BYPASS = defineSecret("PROTECTION_BYPASS");
const APP_BASE_URL = defineString("APP_BASE_URL", { description: "Public https URL of the WATCON web app (no trailing slash)." });
const SCHEDULE = { timeZone: "Asia/Kolkata", retryCount: 2, maxInstances: 1 } as const;

export const attachmentMaintenance = onSchedule({ ...SCHEDULE, schedule: "every day 03:30", timeoutSeconds: 300, memory: "512MiB" }, async () => {
  const db = getFirestore();
  const bucket = getStorage().bucket();
  const sessions = await sweepUploadSessions(db, bucket);
  const orphans = await reportOrphans(db, bucket);
  logger.info("attachment maintenance", { sessions, scanned: orphans.scanned, orphans: orphans.orphans.length, truncated: orphans.truncated, sample: orphans.orphans.slice(0, 20) });
});

export const authMaintenance = onSchedule({ ...SCHEDULE, schedule: "every day 03:45", timeoutSeconds: 120 }, async () => {
  logger.info("auth maintenance", await sweepAuthArtifacts(getFirestore()));
});

export const dailyReminders = onSchedule({ ...SCHEDULE, schedule: "every day 08:30", secrets: [JOB_SECRET, PROTECTION_BYPASS], timeoutSeconds: 300 }, async (event) => {
  logger.info("daily reminders", await callAppJob(APP_BASE_URL.value(), JOB_SECRET.value(), "reminders", istDay(event.scheduleTime), fetch, PROTECTION_BYPASS.value()));
});

export const nightlyReconciliation = onSchedule({ ...SCHEDULE, schedule: "every day 02:15", secrets: [JOB_SECRET, PROTECTION_BYPASS], timeoutSeconds: 540, memory: "256MiB" }, async (event) => {
  logger.info("nightly reconciliation", await callAppJob(APP_BASE_URL.value(), JOB_SECRET.value(), "reconcile", istDay(event.scheduleTime), fetch, PROTECTION_BYPASS.value()));
});

/*
 * Public self-registration is disabled at the project level (Identity Toolkit config
 * client.permissions.disabledUserSignup = true — no Identity Platform upgrade, no blocking function, no cost).
 * Accounts are created only by administrators inside the app or by the init script (Admin SDK is not affected).
 * Defence in depth: an account without the `orgId` claim and an active WATCON profile can never obtain a session.
 */
