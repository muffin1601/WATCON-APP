import "client-only";
import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, inMemoryPersistence, initializeAuth, type Auth } from "firebase/auth";
import { publicFirebaseConfig } from "./config";

/**
 * Firebase Web SDK — BROWSER ONLY, and deliberately limited to Authentication.
 *
 * Security model (see docs/firebase-migration/SECURITY.md): the browser never reads or
 * writes Firestore / Storage directly. It signs in, hands the short-lived ID token to the
 * server, which mints an httpOnly session cookie. `inMemoryPersistence` keeps no refresh
 * token in localStorage / IndexedDB, so an XSS bug cannot steal a long-lived credential.
 * Loading only `firebase/auth` also keeps the client bundle small.
 */
let auth: Auth | undefined;

export function firebaseClientApp(): FirebaseApp {
  return getApps().length ? getApp() : initializeApp(publicFirebaseConfig());
}

export function firebaseClientAuth(): Auth {
  if (auth) return auth;
  auth = initializeAuth(firebaseClientApp(), { persistence: inMemoryPersistence });
  if (process.env.NEXT_PUBLIC_FIREBASE_USE_EMULATORS === "true") {
    connectAuthEmulator(auth, process.env.NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_URL || "http://127.0.0.1:9099", { disableWarnings: true });
  }
  return auth;
}
