import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { env } from "@/lib/env";
import { sendMail } from "@/lib/mail";
import { ForbiddenError, RateLimitError, UnauthenticatedError, ValidationError } from "@/lib/errors";
import { adminAuth, adminDb } from "@/lib/firebase/admin";
import { IdentityError, confirmPasswordReset, oobCodeFrom, signInWithPassword, verifyResetCode } from "@/lib/firebase/identity";
import { clearRateLimit, isRateLimited, recordRateLimitHit, reserveAttempt } from "@/lib/firebase/rate-limit";
import { audit, auditTx, nowTs, toDate } from "@/lib/firebase/store";
import { isRoleKey, loginRef, orgOfUid, revokeUserSessions, rolePermissions, sessionRef, userRef } from "./fs-identity";
import type { Api } from "./service.types";
import { GENERIC_LOGIN_ERROR, resetLinkFor } from "./service.shared";
import type { RequestContext, SessionUser } from "./service.types";

/**
 * Authentication on Firebase (Firebase Auth + Firestore).
 *
 * Sign-in: the Server Action verifies the password with Firebase Auth (REST), exchanges the
 * short-lived ID token for a Firebase **session cookie** (httpOnly, Secure, SameSite=Lax) and
 * records the device in `orgs/{org}/sessions/{sha256(cookie)}`. Each request:
 *   1. verifies the cookie signature locally (Google public keys, cached),
 *   2. requires the `orgId` claim, a live session doc (idle + absolute expiry) and an ACTIVE profile,
 *   3. every 5 minutes also asks Firebase whether the account was disabled / tokens revoked.
 * Logout deletes that device's session doc; disable / role change / password reset delete all
 * of the user's session docs AND revoke Firebase tokens.
 */

const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_FAILURES_PER_ACCOUNT_IP = 5;
const LOGIN_MAX_ATTEMPTS_PER_ACCOUNT = 20;
const LOGIN_MAX_FAILURES_PER_IP = 30;
const CHANGE_PASSWORD_MAX_FAILURES = 5;
const RESET_REQUESTS_PER_EMAIL_PER_HOUR = 3;
/** Firebase session cookies live at most 14 days. */
const FIREBASE_MAX_SESSION_MS = 14 * 24 * 3600_000;
const REVOCATION_CHECK_MS = 5 * 60_000;
const MAX_COOKIE_LENGTH = 4096;

const idleMs = () => env().SESSION_IDLE_HOURS * 3600_000;
const maxMs = () => Math.min(env().SESSION_MAX_DAYS * 24 * 3600_000, FIREBASE_MAX_SESSION_MS);
export const sessionCookieMaxAgeSeconds: Api["sessionCookieMaxAgeSeconds"] = () => Math.floor(maxMs() / 1000);
const hashOf = (v: string) => createHash("sha256").update(v).digest("hex");

/**
 * Cookie value = "<sid>.<Firebase session cookie>". `sid` is 32 random bytes per sign-in, so two
 * devices signing in within the same second (byte-identical Firebase cookies) still get separate
 * sessions. The session doc stores the hash of the Firebase cookie it was issued with — a sid can
 * only be used together with its own Firebase cookie.
 */
function splitCookie(token: string): { sid: string; firebase: string } | null {
  const dot = token.indexOf(".");
  const sid = token.slice(0, dot);
  if (dot !== 64 || !/^[0-9a-f]{64}$/.test(sid)) return null;
  return { sid, firebase: token.slice(dot + 1) };
}
function sameHash(a: unknown, b: string): boolean {
  return typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** username or email → Auth email + uid (null when unknown). */
async function resolveIdentifier(identifier: string): Promise<{ email: string; uid: string; orgId: string } | null> {
  const snap = await loginRef(identifier.includes("@") ? "email" : "username", identifier).get();
  if (!snap.exists) return null;
  const uid = snap.get("uid") as string;
  const orgId = snap.get("orgId") as string;
  const profile = await userRef(orgId, uid).get();
  if (!profile.exists) return null;
  return { email: profile.get("email") as string, uid, orgId };
}

async function openSession(uid: string, orgId: string, idToken: string, ctx: RequestContext, action: "auth.login" | null) {
  const firebaseCookie = await adminAuth().createSessionCookie(idToken, { expiresIn: maxMs() });
  const now = Date.now();
  const sid = randomBytes(32).toString("hex");
  const cookie = `${sid}.${firebaseCookie}`;
  await adminDb().runTransaction(async (tx) => {
    tx.create(sessionRef(orgId, sid), {
      userId: uid,
      cookieHash: hashOf(firebaseCookie),
      createdAt: Timestamp.fromMillis(now),
      lastSeenAt: Timestamp.fromMillis(now),
      lastRevocationCheckAt: Timestamp.fromMillis(now),
      expiresAt: Timestamp.fromMillis(now + Math.min(idleMs(), maxMs())),
      absoluteExpiresAt: Timestamp.fromMillis(now + maxMs()),
      ipAddress: ctx.ip ?? null,
      userAgent: ctx.userAgent?.slice(0, 255) ?? null,
    });
    if (action) {
      tx.update(userRef(orgId, uid), { lastLoginAt: Timestamp.fromMillis(now) });
      auditTx(tx, { organizationId: orgId, actorId: uid, action, entityType: "session", ipAddress: ctx.ip });
    }
  });
  return { cookie, sid };
}

export const login: Api["login"] = async (input, ctx = {}) => {
  const identifier = input.identifier.trim().toLowerCase();
  const ip = ctx.ip ?? "unknown";
  const accountKey = `login:account:${identifier}`;
  const pairKey = `login:pair:${identifier}:${ip}`;
  const ipKey = `login:ip:${ip}`;

  if (
    (await isRateLimited(pairKey, LOGIN_MAX_FAILURES_PER_ACCOUNT_IP, LOGIN_WINDOW_MS)) ||
    (await isRateLimited(accountKey, LOGIN_MAX_ATTEMPTS_PER_ACCOUNT, LOGIN_WINDOW_MS)) ||
    (await isRateLimited(ipKey, LOGIN_MAX_FAILURES_PER_IP, LOGIN_WINDOW_MS))
  ) {
    throw new RateLimitError();
  }
  const [pairOver, accountOver] = await Promise.all([
    reserveAttempt(pairKey, LOGIN_MAX_FAILURES_PER_ACCOUNT_IP, LOGIN_WINDOW_MS),
    reserveAttempt(accountKey, LOGIN_MAX_ATTEMPTS_PER_ACCOUNT, LOGIN_WINDOW_MS),
  ]);
  if (pairOver || accountOver) throw new RateLimitError();

  const who = await resolveIdentifier(identifier);
  if (!who) {
    await recordRateLimitHit(ipKey);
    throw new UnauthenticatedError(GENERIC_LOGIN_ERROR);
  }
  let idToken: string;
  try {
    ({ idToken } = await signInWithPassword(who.email, input.password));
  } catch (e) {
    if (e instanceof IdentityError && e.code === "TOO_MANY_ATTEMPTS_TRY_LATER") throw new RateLimitError();
    // USER_DISABLED is reported by Firebase before the password is checked, so it is NOT
    // revealed (it would confirm the account exists). Disabled accounts get the generic error.
    await recordRateLimitHit(ipKey);
    throw new UnauthenticatedError(GENERIC_LOGIN_ERROR);
  }
  const decoded = await adminAuth().verifyIdToken(idToken);
  const profile = await userRef(who.orgId, who.uid).get();
  // Password correct, but the account is not a WATCON member of that org (self-registered, foreign claim…).
  if (decoded.uid !== who.uid || decoded.orgId !== who.orgId || !profile.exists) {
    await recordRateLimitHit(ipKey);
    throw new UnauthenticatedError(GENERIC_LOGIN_ERROR);
  }
  // Only revealed after a correct password, as on PostgreSQL.
  if (profile.get("status") !== "ACTIVE") throw new ForbiddenError("This account has been deactivated. Contact your administrator.");

  await Promise.all([clearRateLimit(pairKey), clearRateLimit(accountKey)]);
  const { cookie } = await openSession(who.uid, who.orgId, idToken, ctx, "auth.login");
  return { token: cookie, user: { id: who.uid, mustChangePassword: profile.get("mustChangePassword") === true } };
};

export const validateSessionToken: Api["validateSessionToken"] = async (token) => {
  if (!token || token.length > MAX_COOKIE_LENGTH) return null;
  const parts = splitCookie(token);
  if (!parts) return null;
  let decoded;
  try {
    decoded = await adminAuth().verifySessionCookie(parts.firebase, false);
  } catch {
    return null;
  }
  const orgId = typeof decoded.orgId === "string" ? decoded.orgId : null;
  if (!orgId) return null;
  const sid = parts.sid;
  const sRef = sessionRef(orgId, sid);
  const [session, profile] = await adminDb().getAll(sRef, userRef(orgId, decoded.uid));
  if (!session.exists || session.get("userId") !== decoded.uid || !sameHash(session.get("cookieHash"), hashOf(parts.firebase))) return null;
  const now = Date.now();
  const expiresAt = toDate(session.get("expiresAt"))?.getTime() ?? 0;
  const absolute = toDate(session.get("absoluteExpiresAt"))?.getTime() ?? 0;
  if (expiresAt <= now || absolute <= now || !profile.exists || profile.get("status") !== "ACTIVE") {
    await sRef.delete().catch(() => undefined);
    return null;
  }
  const lastSeen = toDate(session.get("lastSeenAt"))?.getTime() ?? 0;
  if (now - lastSeen > REVOCATION_CHECK_MS) {
    // Periodic full check with Firebase: account disabled / tokens revoked outside WATCON.
    try {
      await adminAuth().verifySessionCookie(parts.firebase, true);
    } catch {
      await sRef.delete().catch(() => undefined);
      return null;
    }
    await sRef
      .update({ lastSeenAt: Timestamp.fromMillis(now), lastRevocationCheckAt: Timestamp.fromMillis(now), expiresAt: Timestamp.fromMillis(Math.min(now + idleMs(), absolute)) })
      .catch(() => undefined);
  }
  const role = profile.get("roleKey");
  if (!isRoleKey(role)) return null;
  return {
    id: decoded.uid,
    sessionId: sid,
    organizationId: orgId,
    fullName: profile.get("fullName") as string,
    email: profile.get("email") as string,
    username: profile.get("username") as string,
    employeeCode: profile.get("employeeCode") as string,
    role,
    permissions: await rolePermissions(orgId, role),
    mustChangePassword: profile.get("mustChangePassword") === true,
  } satisfies SessionUser;
};

export const logout: Api["logout"] = async (token) => {
  const parts = splitCookie(token);
  if (!parts) return;
  let decoded;
  try {
    decoded = await adminAuth().verifySessionCookie(parts.firebase, false);
  } catch {
    return;
  }
  const orgId = typeof decoded.orgId === "string" ? decoded.orgId : null;
  if (!orgId) return;
  const sRef = sessionRef(orgId, parts.sid);
  const snap = await sRef.get();
  if (!snap.exists || !sameHash(snap.get("cookieHash"), hashOf(parts.firebase))) return;
  await sRef.delete();
  await audit({ organizationId: orgId, actorId: decoded.uid, action: "auth.logout", entityType: "session" });
};

export const revokeAllSessions: Api["revokeAllSessions"] = async (userId, exceptSessionId) => {
  const orgId = await orgOfUid(userId);
  if (!orgId) return;
  // Keeping one device means its Firebase cookie must stay valid → do not revoke tokens then.
  await revokeUserSessions(orgId, userId, { exceptSessionId, revokeTokens: !exceptSessionId });
};

async function resetLinkForEmail(email: string): Promise<string> {
  // Firebase issues a single-use code (valid 1 hour); WATCON's own page applies it.
  return resetLinkFor(oobCodeFrom(await adminAuth().generatePasswordResetLink(email)));
}

export const requestPasswordReset: Api["requestPasswordReset"] = async (email, ctx = {}) => {
  const normalized = email.trim().toLowerCase();
  const key = `reset:${ctx.ip ?? "unknown"}`;
  if (await isRateLimited(key, 10, 60 * 60_000)) throw new RateLimitError();
  await recordRateLimitHit(key);
  if (await reserveAttempt(`reset:email:${normalized}`, RESET_REQUESTS_PER_EMAIL_PER_HOUR, 60 * 60_000)) return;

  const who = await resolveIdentifier(normalized);
  if (!who) return;
  const profile = await userRef(who.orgId, who.uid).get();
  if (profile.get("status") !== "ACTIVE") return;
  const link = await resetLinkForEmail(who.email);
  await sendMail({
    to: who.email,
    subject: "Reset your Watcon password",
    text: `Hello ${profile.get("fullName")},\n\nUse this link to set a new password (valid for 60 minutes):\n${link}\n\nIf you did not request this, you can ignore this email.`,
  });
  await audit({ organizationId: who.orgId, actorId: who.uid, action: "auth.reset_requested", entityType: "user", entityId: who.uid, ipAddress: ctx.ip });
};

export const createAdminResetLink: Api["createAdminResetLink"] = async (userId) => {
  const u = await adminAuth().getUser(userId);
  if (!u.email) throw new ValidationError("This account has no email address.");
  return resetLinkForEmail(u.email);
};

const invalidLink = () => new ValidationError("This reset link is invalid or has expired. Request a new one.");

export const resetPassword: Api["resetPassword"] = async (token, newPassword) => {
  let email: string;
  try {
    email = await verifyResetCode(token);
  } catch {
    throw invalidLink();
  }
  const who = await resolveIdentifier(email);
  if (!who) throw invalidLink();
  const profile = await userRef(who.orgId, who.uid).get();
  if (profile.get("status") !== "ACTIVE") throw invalidLink();
  try {
    await confirmPasswordReset(token, newPassword);
  } catch {
    // Firebase codes are single-use: a second (or concurrent) use lands here.
    throw new ValidationError("This reset link has already been used or has expired. Request a new one.");
  }
  await revokeUserSessions(who.orgId, who.uid);
  await adminDb().runTransaction(async (tx) => {
    tx.update(userRef(who.orgId, who.uid), { passwordChangedAt: nowTs(), mustChangePassword: false, updatedAt: nowTs() });
    auditTx(tx, { organizationId: who.orgId, actorId: who.uid, action: "auth.password_reset", entityType: "user", entityId: who.uid });
  });
};

/** Returns the replacement session cookie: changing the password revokes every Firebase token, including the current one. */
export const changePassword: Api["changePassword"] = async (user, currentPassword, newPassword) => {
  const key = `change-password:${user.id}`;
  if (await isRateLimited(key, CHANGE_PASSWORD_MAX_FAILURES, LOGIN_WINDOW_MS)) throw new RateLimitError();
  const profile = await userRef(user.organizationId, user.id).get();
  const email = profile.get("email") as string;
  try {
    await signInWithPassword(email, currentPassword);
  } catch (e) {
    if (e instanceof IdentityError && e.code === "TOO_MANY_ATTEMPTS_TRY_LATER") throw new RateLimitError();
    await recordRateLimitHit(key);
    throw new ValidationError("Current password is incorrect.", { currentPassword: "Current password is incorrect." });
  }
  await clearRateLimit(key);
  if (currentPassword === newPassword) {
    throw new ValidationError("New password must be different.", { newPassword: "New password must be different from the current password." });
  }
  await adminAuth().updateUser(user.id, { password: newPassword });
  // Sign out every device (Firebase tokens + session docs), then reopen this device.
  await revokeUserSessions(user.organizationId, user.id);
  // Revocation is recorded in whole seconds; a token minted in the same second would count as revoked.
  await new Promise((r) => setTimeout(r, 1100));
  const { idToken } = await signInWithPassword(email, newPassword);
  const { cookie } = await openSession(user.id, user.organizationId, idToken, {}, null);
  await adminDb().runTransaction(async (tx) => {
    tx.update(userRef(user.organizationId, user.id), { passwordChangedAt: nowTs(), mustChangePassword: false, updatedAt: nowTs() });
    auditTx(tx, { organizationId: user.organizationId, actorId: user.id, action: "auth.password_changed", entityType: "user", entityId: user.id });
  });
  return cookie;
};
