import "server-only";
import { adminDb, firebaseConfig } from "./admin";
import { PRODUCTION_PROJECT_ID } from "./config";

/**
 * Hard stop for anything that creates test organizations in the REAL project (isolated init, tests/firebase-cloud).
 * Allowed only while ALL hold:
 *   1. FIREBASE_CLOUD_TEST_CONFIRM names this project (explicit opt-in per process — see config.ts);
 *   2. Firestore document `system/cloudTest` exists with { allowed: true } (created by the owner for the pre-production phase);
 *   3. Firestore document `system/live` does NOT exist.
 * On go-live: delete `system/cloudTest` and create `system/live` — after that no test code can write here, even by mistake,
 * and `scripts/firebase/test-data.ts` refuses too. Emulators are unaffected.
 */
export async function assertCloudTestAllowed(): Promise<void> {
  const cfg = firebaseConfig();
  if (cfg.emulators) return;
  if (cfg.projectId !== PRODUCTION_PROJECT_ID || process.env.FIREBASE_CLOUD_TEST_CONFIRM !== PRODUCTION_PROJECT_ID) throw new Error("Isolated test organizations need FIREBASE_CLOUD_TEST_CONFIRM for this project.");
  const [marker, live] = await Promise.all([adminDb().doc("system/cloudTest").get(), adminDb().doc("system/live").get()]);
  if (live.exists) throw new Error("system/live exists: this project holds company data — test organizations are disabled.");
  if (marker.get("allowed") !== true) throw new Error("system/cloudTest marker missing: cloud test organizations are not enabled for this project.");
}
