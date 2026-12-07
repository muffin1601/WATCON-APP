import "server-only";
import { firebaseConfig } from "./admin";

/**
 * Minimal server-side client for the Firebase Auth (Identity Toolkit) REST API — the same
 * endpoints the browser SDK calls. Used for the steps the Admin SDK cannot do:
 *  - verify an email + password (sign-in, "current password" check),
 *  - check / apply a password-reset code (oobCode).
 *
 * Why server-side: the existing login form posts to a Server Action. Keeping the password
 * check on the server keeps WATCON's own rate limits, the username → email lookup (no public
 * enumeration endpoint) and lets the browser hold only an httpOnly session cookie — no
 * Firebase tokens in browser storage. The web API key is an identifier, not a secret.
 */
export type IdentityErrorCode =
  | "INVALID_LOGIN_CREDENTIALS"
  | "EMAIL_NOT_FOUND"
  | "INVALID_PASSWORD"
  | "USER_DISABLED"
  | "TOO_MANY_ATTEMPTS_TRY_LATER"
  | "EXPIRED_OOB_CODE"
  | "INVALID_OOB_CODE"
  | "WEAK_PASSWORD"
  | "OPERATION_NOT_ALLOWED"
  | "UNKNOWN";

export class IdentityError extends Error {
  constructor(readonly code: IdentityErrorCode) {
    super(`Firebase Auth: ${code}`);
    this.name = "IdentityError";
  }
}

function apiKey(): string {
  if (firebaseConfig().emulators) return "demo-api-key";
  const key = process.env.FIREBASE_WEB_API_KEY?.trim() || process.env.NEXT_PUBLIC_FIREBASE_API_KEY?.trim();
  if (!key) throw new Error("Firebase web API key missing (NEXT_PUBLIC_FIREBASE_API_KEY)");
  return key;
}

function baseUrl(): string {
  if (firebaseConfig().emulators) return `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1`;
  return "https://identitytoolkit.googleapis.com/v1";
}

async function call<T>(method: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${baseUrl()}/${method}?key=${encodeURIComponent(apiKey())}`, {
    method: "POST",
    // The web API key is restricted by HTTP referrer; server-to-server calls send the app origin as Referer (no browser involved).
    headers: { "content-type": "application/json", referer: `${(process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "")}/` },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!res.ok) {
    // e.g. "TOO_MANY_ATTEMPTS_TRY_LATER : Access to this account has been temporarily disabled…"
    const raw = (json.error?.message ?? "UNKNOWN").split(/[ :]/)[0] as IdentityErrorCode;
    const known: IdentityErrorCode[] = ["INVALID_LOGIN_CREDENTIALS", "EMAIL_NOT_FOUND", "INVALID_PASSWORD", "USER_DISABLED", "TOO_MANY_ATTEMPTS_TRY_LATER", "EXPIRED_OOB_CODE", "INVALID_OOB_CODE", "WEAK_PASSWORD", "OPERATION_NOT_ALLOWED"];
    throw new IdentityError(known.includes(raw) ? raw : "UNKNOWN");
  }
  return json;
}

/** Verifies email + password; returns a short-lived ID token (exchanged for a session cookie). */
export async function signInWithPassword(email: string, password: string): Promise<{ idToken: string; uid: string }> {
  const r = await call<{ idToken: string; localId: string }>("accounts:signInWithPassword", { email, password, returnSecureToken: true });
  return { idToken: r.idToken, uid: r.localId };
}

/** Checks a password-reset code without using it; returns the account email. */
export async function verifyResetCode(oobCode: string): Promise<string> {
  const r = await call<{ email: string; requestType?: string }>("accounts:resetPassword", { oobCode });
  if (r.requestType && r.requestType !== "PASSWORD_RESET") throw new IdentityError("INVALID_OOB_CODE");
  return r.email.toLowerCase();
}

/** Applies a password-reset code (single use). */
export async function confirmPasswordReset(oobCode: string, newPassword: string): Promise<string> {
  const r = await call<{ email: string }>("accounts:resetPassword", { oobCode, newPassword });
  return r.email.toLowerCase();
}

/** Extracts the oobCode from a Firebase action link (generatePasswordResetLink). */
export function oobCodeFrom(link: string): string {
  const code = new URL(link).searchParams.get("oobCode");
  if (!code) throw new Error("Password reset link has no code");
  return code;
}
