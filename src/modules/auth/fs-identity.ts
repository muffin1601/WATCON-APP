import "server-only";
import { cache } from "react";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { adminAuth, adminDb } from "@/lib/firebase/admin";
import { COL, TOP, uniqueKey } from "@/lib/firebase/paths";
import { col, ref } from "@/lib/firebase/store";
import { PERMISSION_KEYS, ROLE_KEYS, isSuperAdminOnly, type RoleKey } from "@/lib/permissions/definitions";

/**
 * Identity records on Firebase.
 *
 *  - Firebase Authentication holds the credential (email + password hash), the `disabled`
 *    flag and the custom claim `orgId`. Auth uid == WATCON user id (a UUID we choose).
 *  - `orgs/{org}/users/{uid}` holds the profile: role, status, departments, codes.
 *  - `logins/{uniqueKey("username"|"email", value)}` = { uid, orgId } — resolves the sign-in
 *    identifier before the organisation is known; also the global username uniqueness guard.
 *  - `orgs/{org}/roles/{ROLE_KEY}` = { permissions[] } — editable grants (Settings → Roles).
 *  - `orgs/{org}/sessions/{sha256(cookie)}` — one doc per signed-in device (idle expiry,
 *    per-device logout, revocation).
 *
 * An Auth account WITHOUT a matching active profile (e.g. someone calling the public sign-up
 * endpoint with the web API key) can never obtain a session: every check requires the
 * `orgId` claim AND an ACTIVE profile in that organisation.
 */

export const loginRef = (kind: "username" | "email", value: string) => adminDb().collection(TOP.logins).doc(uniqueKey(kind, value.trim().toLowerCase()));
export const userRef = (orgId: string, uid: string) => ref(orgId, COL.users, uid);
export const roleRef = (orgId: string, role: RoleKey) => ref(orgId, COL.roles, role);
export const sessionRef = (orgId: string, sid: string) => ref(orgId, COL.sessions, sid);

/** Effective permissions of a role (code catalogue is the source of truth; SUPER_ADMIN holds all). */
export function effectivePermissions(role: RoleKey, granted: unknown): string[] {
  if (role === "SUPER_ADMIN") return [...PERMISSION_KEYS];
  const keys = new Set(PERMISSION_KEYS as string[]);
  return (Array.isArray(granted) ? granted : []).filter((k): k is string => typeof k === "string" && keys.has(k) && !isSuperAdminOnly(k));
}

/** Role grants, deduplicated per request. */
export const rolePermissions = cache(async (orgId: string, role: RoleKey): Promise<string[]> => {
  const snap = await roleRef(orgId, role).get();
  return effectivePermissions(role, snap.get("permissions"));
});

export function isRoleKey(v: unknown): v is RoleKey {
  return typeof v === "string" && (ROLE_KEYS as readonly string[]).includes(v);
}

/** orgId custom claim of an Auth account (null for accounts WATCON did not create). */
export async function orgOfUid(uid: string): Promise<string | null> {
  try {
    const u = await adminAuth().getUser(uid);
    const org = u.customClaims?.orgId;
    return typeof org === "string" && org ? org : null;
  } catch {
    return null;
  }
}

/** Deletes every session doc of a user (except one) and revokes Firebase refresh tokens / session cookies. */
export async function revokeUserSessions(orgId: string, uid: string, opts: { exceptSessionId?: string; revokeTokens?: boolean } = {}): Promise<void> {
  const snap = await col(orgId, COL.sessions).where("userId", "==", uid).get();
  const batch = adminDb().batch();
  for (const d of snap.docs) if (d.id !== opts.exceptSessionId) batch.delete(d.ref);
  await batch.commit();
  if (opts.revokeTokens !== false) await adminAuth().revokeRefreshTokens(uid);
}

/** Session docs of a user, for deletion inside a transaction (read phase). */
export async function sessionDocsTx(tx: Transaction, orgId: string, uid: string) {
  return (await tx.get(col(orgId, COL.sessions).where("userId", "==", uid))).docs;
}

export type ProfileDoc = DocumentData & {
  id: string;
  organizationId: string;
  employeeCode: string;
  username: string;
  email: string;
  fullName: string;
  roleKey: RoleKey;
  status: "ACTIVE" | "INACTIVE";
  mustChangePassword: boolean;
};
