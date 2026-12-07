import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { CTX, freshInstall, memberSession, pw, signIn } from "./fixtures";

/**
 * Batch 2 — Firebase Authentication + server sessions + initialization (emulators only).
 */
describe.skipIf(!hasEmulators)("Firebase auth & initialization (emulator)", async () => {
  const auth = await import("@/modules/auth/service");
  const { adminAuth, adminDb } = await import("@/lib/firebase/admin");
  const { initializeFirebase } = await import("@/lib/firebase/init");
  const members = await import("@/modules/members/service");
  const settings = await import("@/modules/settings/service");
  const { oobCodeFrom } = await import("@/lib/firebase/identity");

  let install: Awaited<ReturnType<typeof freshInstall>>;
  beforeEach(async () => {
    install = await freshInstall();
  });

  describe("initialization", () => {
    it("creates org, roles, settings, counters and exactly one Super Admin; re-runs are no-ops", async () => {
      expect(install.orgCreated).toBe(true);
      expect(install.rolesCreated).toHaveLength(9);
      expect(install.settingsCreated).toBe(true);
      expect(install.countersCreated).toBeGreaterThan(20);
      expect(install.superAdmin).toBe("created");

      const again = await initializeFirebase({ orgName: "Other", admin: { name: "Second", email: "second@watcon.test", username: "second", password: pw() } });
      expect(again.orgId).toBe(install.orgId);
      expect(again.orgCreated).toBe(false);
      expect(again.rolesCreated).toEqual([]);
      expect(again.countersCreated).toBe(0);
      expect(again.superAdmin).toBe("exists");
      // The second admin was never created anywhere.
      await expect(adminAuth().getUserByEmail("second@watcon.test")).rejects.toThrow();
      const users = await adminDb().collection(`orgs/${install.orgId}/users`).get();
      expect(users.size).toBe(1);
      // No business records.
      for (const c of ["projects", "tasks", "parties", "items", "brands", "departments"]) {
        expect((await adminDb().collection(`orgs/${install.orgId}/${c}`).get()).size).toBe(0);
      }
    });

    it("keeps customised role grants on re-run and never grants super-admin-only permissions", async () => {
      const { user: sa } = await signIn("owner", install.admin.password);
      await settings.updateRolePermissions(sa, { role: "USER", permissions: ["dashboard.view"] });
      await initializeFirebase({ orgName: "x" });
      const role = await adminDb().doc(`orgs/${install.orgId}/roles/USER`).get();
      expect(role.get("permissions")).toEqual(["dashboard.view"]);
      await expect(settings.updateRolePermissions(sa, { role: "ADMIN", permissions: ["audit.view"] })).rejects.toThrow(/Super Admin/);
    });

    it("rejects a weak bootstrap password and stores nothing", async () => {
      const { clearFirestore, clearAuth } = await import("./helpers");
      await clearFirestore();
      await clearAuth();
      await expect(initializeFirebase({ orgName: "x", admin: { name: "Owner", email: "o@watcon.test", username: "owner", password: "short" } })).rejects.toThrow(/password/i);
      expect((await adminAuth().listUsers()).users).toHaveLength(0);
    });
  });

  describe("sign-in, session, logout", () => {
    it("signs in by username or email, validates the cookie server-side and logs out one device", async () => {
      const a = await signIn("owner", install.admin.password);
      const b = await signIn("OWNER@watcon.test", install.admin.password);
      expect(a.user.role).toBe("SUPER_ADMIN");
      expect(a.user.organizationId).toBe(install.orgId);
      expect(a.user.permissions).toContain("audit.view");
      expect(a.token.length).toBeGreaterThan(200);
      await auth.logout(a.token);
      expect(await auth.validateSessionToken(a.token)).toBeNull();
      // The other device stays signed in.
      expect(await auth.validateSessionToken(b.token)).not.toBeNull();
    });

    it("gives one generic error for unknown users and wrong passwords, then rate-limits", async () => {
      await expect(auth.login({ identifier: "nobody", password: "x" }, CTX)).rejects.toThrow(auth.GENERIC_LOGIN_ERROR);
      await expect(auth.login({ identifier: "owner", password: "wrong-password-1" }, CTX)).rejects.toThrow(auth.GENERIC_LOGIN_ERROR);
      // 5 failures per account + IP are allowed (same limit as PostgreSQL); the 6th attempt is refused.
      for (let i = 0; i < 4; i++) await expect(auth.login({ identifier: "owner", password: `wrong-${i}` }, CTX)).rejects.toThrow(auth.GENERIC_LOGIN_ERROR);
      await expect(auth.login({ identifier: "owner", password: "wrong-x" }, CTX)).rejects.toThrow(/Too many attempts/);
      // Even the right password is refused while locked out (same account + IP).
      await expect(auth.login({ identifier: "owner", password: install.admin.password }, CTX)).rejects.toThrow(/Too many attempts/);
    });

    it("rejects tampered or foreign cookies", async () => {
      const { token, user } = await signIn("owner", install.admin.password);
      expect(await auth.validateSessionToken(`${token.slice(0, -4)}AAAA`)).toBeNull();
      // A valid sid paired with another account's (valid) Firebase cookie is refused.
      const other = await memberSession(user, "USER");
      expect(await auth.validateSessionToken(`${token.slice(0, 64)}.${other.token.slice(65)}`)).toBeNull();
      expect(await auth.validateSessionToken(token.slice(65))).toBeNull();
      expect(await auth.validateSessionToken("not-a-cookie")).toBeNull();
      expect(await auth.validateSessionToken("x".repeat(5000))).toBeNull();
    });

    it("refuses self-registered Firebase accounts (no org claim / no WATCON profile)", async () => {
      const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
      const password = pw();
      const res = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "intruder@evil.test", password, returnSecureToken: true }) });
      const body = (await res.json()) as { idToken: string };
      expect(res.ok).toBe(true);
      await expect(auth.login({ identifier: "intruder@evil.test", password }, CTX)).rejects.toThrow(auth.GENERIC_LOGIN_ERROR);
      // Even a valid Firebase session cookie for that account gets no WATCON session.
      const cookie = await adminAuth().createSessionCookie(body.idToken, { expiresIn: 3600_000 });
      expect(await auth.validateSessionToken(cookie)).toBeNull();
      expect(await auth.validateSessionToken(`${"a".repeat(64)}.${cookie}`)).toBeNull();
    });
  });

  describe("account lifecycle", () => {
    it("disabling an employee ends their sessions, disables Firebase sign-in, and re-enabling restores access", async () => {
      const { user: sa } = await signIn("owner", install.admin.password);
      const emp = await memberSession(sa, "USER");
      expect(await auth.validateSessionToken(emp.token)).not.toBeNull();
      await members.setMemberStatus(sa, emp.id, "INACTIVE");
      expect(await auth.validateSessionToken(emp.token)).toBeNull();
      expect((await adminAuth().getUser(emp.id)).disabled).toBe(true);
      await expect(auth.login({ identifier: emp.username, password: emp.password }, { ip: "198.51.100.7" })).rejects.toThrow(auth.GENERIC_LOGIN_ERROR);
      await members.setMemberStatus(sa, emp.id, "ACTIVE");
      expect((await signIn(emp.username, emp.password)).user.id).toBe(emp.id);
    });

    it("a role change takes effect immediately (old sessions revoked) and role grants drive permissions", async () => {
      const { user: sa } = await signIn("owner", install.admin.password);
      const emp = await memberSession(sa, "USER");
      expect(emp.user.permissions).not.toContain("projects.create");
      const before = await members.getMember(sa, emp.id);
      await members.updateMember(sa, emp.id, { fullName: before.member.fullName, email: emp.email, username: emp.username, role: "ADMIN", additionalDepartmentIds: [] });
      expect(await auth.validateSessionToken(emp.token)).toBeNull();
      const again = await signIn(emp.username, emp.password);
      expect(again.user.role).toBe("ADMIN");
      expect(again.user.permissions).toContain("projects.create");
      await settings.updateRolePermissions(sa, { role: "ADMIN", permissions: ["dashboard.view"] });
      expect((await auth.validateSessionToken(again.token))!.permissions).toEqual(["dashboard.view"]);
    });

    it("only a Super Admin creates administrators; admins manage employees only", async () => {
      const { user: sa } = await signIn("owner", install.admin.password);
      const admin = await memberSession(sa, "ADMIN");
      await expect(memberSession(admin.user, "ADMIN")).rejects.toThrow(/Super Admin/);
      const emp = await memberSession(admin.user, "PURCHASE");
      expect(emp.user.role).toBe("PURCHASE");
      await expect(members.setMemberStatus(admin.user, sa.id, "INACTIVE")).rejects.toThrow();
      await expect(members.setMemberStatus(emp.user, admin.id, "INACTIVE")).rejects.toThrow();
      await expect(members.setMemberStatus(sa, sa.id, "INACTIVE")).rejects.toThrow(/own account/);
    });

    it("change password: verifies the current one, revokes other devices, returns a fresh cookie", async () => {
      const a = await signIn("owner", install.admin.password);
      const other = await signIn("owner", install.admin.password);
      await expect(auth.changePassword(a.user, "wrong-current-1", pw())).rejects.toThrow(/Current password/);
      const next = pw();
      const fresh = await auth.changePassword(a.user, install.admin.password, next);
      expect(fresh).toBeTruthy();
      expect(await auth.validateSessionToken(other.token)).toBeNull();
      expect(await auth.validateSessionToken(a.token)).toBeNull();
      expect((await auth.validateSessionToken(fresh!))!.id).toBe(a.user.id);
      await expect(auth.login({ identifier: "owner", password: install.admin.password }, { ip: "198.51.100.8" })).rejects.toThrow(auth.GENERIC_LOGIN_ERROR);
      expect((await signIn("owner", next)).user.id).toBe(a.user.id);
    });

    it("password reset: admin link works once, revokes sessions and clears the forced change", async () => {
      const { user: sa } = await signIn("owner", install.admin.password);
      const emp = await memberSession(sa, "USER");
      expect(emp.user.mustChangePassword).toBe(true);
      const link = await members.issueMemberResetLink(sa, emp.id);
      expect(link).toMatch(/\/reset-password\?token=/);
      expect(await auth.validateSessionToken(emp.token)).toBeNull();
      const code = new URL(link).searchParams.get("token")!;
      const next = pw();
      await auth.resetPassword(code, next);
      await expect(auth.resetPassword(code, pw())).rejects.toThrow(/invalid|used|expired/i);
      const after = await signIn(emp.username, next);
      expect(after.user.mustChangePassword).toBe(false);
    });

    it("self-service reset request is silent for unknown emails and issues a working code for real ones", async () => {
      await expect(auth.requestPasswordReset("nobody@watcon.test", CTX)).resolves.toBeUndefined();
      await expect(auth.requestPasswordReset("owner@watcon.test", CTX)).resolves.toBeUndefined();
      const code = oobCodeFrom(await adminAuth().generatePasswordResetLink("owner@watcon.test"));
      const next = pw();
      await auth.resetPassword(code, next);
      expect((await signIn("owner", next)).user.role).toBe("SUPER_ADMIN");
    });

    it("duplicate email / username are refused case-insensitively and leave no orphan Auth account", async () => {
      const { user: sa } = await signIn("owner", install.admin.password);
      await expect(members.createMember(sa, { fullName: "Dup", email: "OWNER@watcon.test", username: "fresh1", role: "USER", password: pw(), additionalDepartmentIds: [] })).rejects.toThrow(/email/);
      await expect(members.createMember(sa, { fullName: "Dup", email: "fresh@watcon.test", username: "Owner", role: "USER", password: pw(), additionalDepartmentIds: [] })).rejects.toThrow(/username/);
      expect((await adminAuth().listUsers()).users).toHaveLength(1);
    });
  });
});
