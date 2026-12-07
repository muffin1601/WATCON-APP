/**
 * Emulator fixtures for the Batch 2 tests (demo-watcon only). Passwords are random per run â€”
 * nothing here is a real credential.
 */
import { randomBytes } from "node:crypto";

export const pw = () => `Tst${randomBytes(9).toString("base64url")}9a`;
export const CTX = { ip: "203.0.113.10", userAgent: "vitest" };

/**
 * Cloud: NO wipe and NO shared state. Every call creates its own organization (own roles, settings, counters, Super Admin) â€”
 * numbering, counts and names are fresh, so the unmodified test files run without an empty database.
 */
export async function freshInstall(orgName = "Watcon Test Co") {
  const { resetFsCache } = await import("@/lib/firebase/store");
  const { initializeFirebase } = await import("@/lib/firebase/init");
  resetFsCache();
  const tag = randomBytes(4).toString("hex");
  const admin = { name: "Owner Admin", email: `owner.${tag}@watcon.test`, username: `owner${tag}`, password: pw() };
  const result = await initializeFirebase({ orgName, admin, isolated: true });
  cloudOwner.username = admin.username;
  return { ...result, admin };
}
const cloudOwner = { username: "owner" };

/** Real sign-in path: password check with Firebase Auth â†’ session cookie â†’ validated SessionUser. */
export async function signIn(identifier: string, password: string) {
  const { login, validateSessionToken } = await import("@/modules/auth/service");
  const { token } = await login({ identifier: identifier === "owner" ? cloudOwner.username : identifier, password }, CTX);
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

