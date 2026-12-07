import "server-only";
import { applicationDefault, cert, getApps, initializeApp, type App, type Credential } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
// Same module instance as the Timestamp / FieldValue the services import (a second copy of the Firestore client breaks instanceof checks).
import { Firestore, initializeFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { Storage } from "@google-cloud/storage";
import type { GoogleAuth } from "google-auth-library";
import { keylessConfigured, keylessGoogleAuth } from "./keyless";
import { serverFirebaseConfig, type ServerFirebaseConfig } from "./config";

/**
 * Firebase Admin SDK — SERVER ONLY. `server-only` makes any import from a Client Component
 * a build error, so the Admin SDK and its credentials can never reach a browser bundle.
 *
 * Credentials (first match wins; never logged):
 *  1. Emulators (FIRESTORE_EMULATOR_HOST etc. set): no credentials, "demo-" project only.
 *  2. FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY (Vercel: literal "\n" accepted).
 *  3. Keyless (Vercel): GCP_WIF_AUDIENCE + GCP_SERVICE_ACCOUNT_EMAIL — Workload Identity Federation, see keyless.ts.
 *  4. GOOGLE_APPLICATION_CREDENTIALS → service-account JSON outside the repository.
 *
 * Everything is created lazily on first use, so `next build` never needs credentials,
 * and cached on globalThis so dev hot-reloads reuse one app / one connection pool.
 */
const APP_NAME = "watcon-server";

type Cache = { app?: App; db?: Firestore; cfg?: ServerFirebaseConfig; auth?: GoogleAuth; bucket?: ReturnType<Storage["bucket"]> };
const g = globalThis as unknown as { __watconFirebase?: Cache };
const cache: Cache = (g.__watconFirebase ??= {});

function keylessAuth(cfg: ServerFirebaseConfig): GoogleAuth {
  return (cache.auth ??= keylessGoogleAuth(cfg.projectId));
}

function credential(cfg: ServerFirebaseConfig): Credential | undefined {
  if (cfg.emulators) return undefined;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n").trim();
  if (clientEmail && privateKey) return cert({ projectId: cfg.projectId, clientEmail, privateKey });
  if (keylessConfigured()) {
    // Auth only needs access tokens; Firestore / Storage build their own clients on the same GoogleAuth (below),
    // because firebase-admin refuses custom credentials for those two.
    const auth = keylessAuth(cfg);
    return {
      getAccessToken: async () => {
        const client = await auth.getClient();
        const { token } = await client.getAccessToken();
        const expiry = (client as { credentials?: { expiry_date?: number | null } }).credentials?.expiry_date;
        return { access_token: token ?? "", expires_in: Math.max(60, Math.floor(((expiry ?? Date.now() + 3_300_000) - Date.now()) / 1000)) };
      },
    };
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return applicationDefault();
  throw new Error("Firebase Admin credentials missing: set GOOGLE_APPLICATION_CREDENTIALS (path to the service-account JSON) or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY");
}

export function firebaseConfig(): ServerFirebaseConfig {
  return (cache.cfg ??= serverFirebaseConfig());
}

export function adminApp(): App {
  if (cache.app) return cache.app;
  const cfg = firebaseConfig();
  const existing = getApps().find((a) => a.name === APP_NAME);
  const cred = credential(cfg);
  cache.app = existing ?? initializeApp({ projectId: cfg.projectId, storageBucket: cfg.storageBucket, ...(cred ? { credential: cred } : {}), ...(keylessConfigured() && !cfg.emulators ? { serviceAccountId: process.env.GCP_SERVICE_ACCOUNT_EMAIL!.trim() } : {}) }, APP_NAME);
  return cache.app;
}

/**
 * Firestore (default database, asia-south1).
 * `preferRest`: plain HTTP/REST instead of loading gRPC until a streaming call needs it —
 * noticeably faster cold starts on serverless (Vercel). Mappers must write `null`, never
 * `undefined` (Firestore rejects undefined — a deliberate guard against half-filled records).
 */
export function adminDb(): Firestore {
  // The emulator path does not support the REST transport without credentials.
  if (cache.db) return cache.db;
  const cfg = firebaseConfig();
  if (!cfg.emulators && keylessConfigured()) {
    return (cache.db = new Firestore({ projectId: cfg.projectId, preferRest: true, auth: keylessAuth(cfg) } as ConstructorParameters<typeof Firestore>[0]));
  }
  return (cache.db = initializeFirestore(adminApp(), { preferRest: !cfg.emulators }));
}

export function adminAuth(): Auth {
  return getAuth(adminApp());
}

/** The private attachments bucket. Objects are never public; reads go through the server. */
export function adminBucket() {
  const cfg = firebaseConfig();
  if (!cfg.emulators && keylessConfigured()) {
    return (cache.bucket ??= new Storage({ projectId: cfg.projectId, authClient: keylessAuth(cfg) }).bucket(cfg.storageBucket));
  }
  return getStorage(adminApp()).bucket(cfg.storageBucket);
}
