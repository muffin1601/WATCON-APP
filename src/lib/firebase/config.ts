/**
 * Firebase configuration — pure, isomorphic parsing (no SDK imports, no secrets).
 *
 *  - `publicFirebaseConfig()` reads only NEXT_PUBLIC_* values (safe for the browser bundle).
 *  - `serverFirebaseConfig()` reads server values; credentials themselves are never parsed
 *    here — `admin.ts` resolves them (GOOGLE_APPLICATION_CREDENTIALS or env key pair).
 *
 * Safety: tests and the emulator suite must never reach the real project. When emulators
 * are configured the project id must start with "demo-" (Firebase guarantees demo projects
 * have no cloud resources), and Vitest refuses to run without emulators.
 */

export const PRODUCTION_PROJECT_ID = "watcon-app-8779f";
export const EMULATOR_PROJECT_ID = "demo-watcon";
export const FIREBASE_REGION_DEFAULT = "asia-south1";

export type PublicFirebaseConfig = {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
};

export const PUBLIC_ENV_KEYS = [
  "NEXT_PUBLIC_FIREBASE_API_KEY",
  "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN",
  "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
  "NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET",
  "NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID",
  "NEXT_PUBLIC_FIREBASE_APP_ID",
] as const;

/**
 * Browser config. NEXT_PUBLIC_* must be referenced literally so Next.js can inline them.
 * These values identify the project; they are not secrets (access is enforced by rules).
 */
export function publicFirebaseConfig(): PublicFirebaseConfig {
  const cfg = {
    apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? "",
    authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? "",
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "",
    storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ?? "",
    messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID ?? "",
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID ?? "",
  };
  const useEmulators = process.env.NEXT_PUBLIC_FIREBASE_USE_EMULATORS === "true";
  if (useEmulators) {
    // The emulator accepts any API key; force the demo project so nothing reaches production.
    return { ...cfg, apiKey: cfg.apiKey || "demo-api-key", projectId: EMULATOR_PROJECT_ID, authDomain: `${EMULATOR_PROJECT_ID}.firebaseapp.com`, storageBucket: `${EMULATOR_PROJECT_ID}.appspot.com` };
  }
  const missing = Object.entries(cfg)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) throw new Error(`Firebase web config incomplete: missing ${missing.join(", ")} (set the NEXT_PUBLIC_FIREBASE_* variables)`);
  return cfg;
}

export type ServerFirebaseConfig = {
  projectId: string;
  storageBucket: string;
  region: string;
  /** True when every Admin SDK service talks to the Local Emulator Suite. */
  emulators: boolean;
};

type Env = Record<string, string | undefined>;

/** Emulator host variables the Admin SDK honours automatically. */
export const EMULATOR_ENV_KEYS = ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST"] as const;

export function serverFirebaseConfig(e: Env = process.env): ServerFirebaseConfig {
  const set = EMULATOR_ENV_KEYS.filter((k) => !!e[k]);
  const emulators = set.length > 0;
  // Partial emulator config would send some calls to production — refuse.
  if (emulators && set.length !== EMULATOR_ENV_KEYS.length) {
    throw new Error(`Firebase emulators partially configured: set all of ${EMULATOR_ENV_KEYS.join(", ")} or none`);
  }
  const isTest = e.NODE_ENV === "test" || !!e.VITEST;
  // Explicit, double-keyed opt-in for the real-cloud test run (tests/firebase-cloud): it never wipes anything.
  const cloudTest = e.FIREBASE_CLOUD_TEST_CONFIRM === PRODUCTION_PROJECT_ID && e.FIREBASE_PROJECT_ID === PRODUCTION_PROJECT_ID;
  if (isTest && !emulators && !cloudTest) {
    throw new Error("Refusing to use Firebase in tests without the Local Emulator Suite (run tests via `npm run test:firebase`)");
  }
  const projectId = emulators ? e.FIREBASE_EMULATOR_PROJECT_ID || EMULATOR_PROJECT_ID : e.FIREBASE_PROJECT_ID || "";
  if (!projectId) throw new Error("FIREBASE_PROJECT_ID is not configured");
  if (emulators && !projectId.startsWith("demo-")) {
    throw new Error(`Emulator project id must start with "demo-" (got "${projectId}") so no request can reach a real project`);
  }
  const storageBucket = emulators ? `${projectId}.appspot.com` : e.FIREBASE_STORAGE_BUCKET || "";
  if (!storageBucket) throw new Error("FIREBASE_STORAGE_BUCKET is not configured");
  return { projectId, storageBucket, region: e.FIREBASE_REGION || FIREBASE_REGION_DEFAULT, emulators };
}
