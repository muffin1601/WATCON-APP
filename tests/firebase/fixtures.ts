/**
 * Emulator fixtures for the Batch 2 tests (demo-watcon only). Passwords are random per run —
 * nothing here is a real credential.
 */
import { randomBytes } from "node:crypto";
import { clearAuth, clearFirestore } from "./helpers";

export const pw = () => `Tst${randomBytes(9).toString("base64url")}9a`;
export const CTX = { ip: "203.0.113.10", userAgent: "vitest" };

export async function freshInstall(orgName = "Watcon Test Co") {
  const { resetFsCache } = await import("@/lib/firebase/store");
  const { initializeFirebase } = await import("@/lib/firebase/init");
  await clearFirestore();
  await clearAuth();
  resetFsCache();
  const admin = { name: "Owner Admin", email: "owner@watcon.test", username: "owner", password: pw() };
  const result = await initializeFirebase({ orgName, admin });
  return { ...result, admin };
}

/** Real sign-in path: password check with Firebase Auth → session cookie → validated SessionUser. */
export async function signIn(identifier: string, password: string) {
  const { login, validateSessionToken } = await import("@/modules/auth/service");
  const { token } = await login({ identifier, password }, CTX);
  const user = await validateSessionToken(token);
  if (!user) throw new Error("session did not validate");
  return { token, user };
}

type Actor = Awaited<ReturnType<typeof signIn>>["user"];

let seq = 0;
/** Creates an employee through the members service and returns its credentials. */
export async function makeMember(by: Actor, role: string, extra: Record<string, unknown> = {}) {
  const { createMember } = await import("@/modules/members/service");
  seq += 1;
  const password = pw();
  const username = `user${seq}${randomBytes(2).toString("hex")}`;
  const email = `${username}@watcon.test`;
  const created = await createMember(by, { fullName: `Person ${seq}`, email, username, role, password, additionalDepartmentIds: [], ...extra });
  return { id: created!.id, username, email, password };
}

export async function memberSession(by: Actor, role: string, extra: Record<string, unknown> = {}) {
  const m = await makeMember(by, role, extra);
  return { ...m, ...(await signIn(m.username, m.password)) };
}
