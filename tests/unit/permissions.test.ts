import { describe, expect, it } from "vitest";
import { PERMISSIONS, can, defaultPermissionsFor, isSuperAdminOnly, type Actor } from "@/lib/permissions/definitions";

const actor = (role: Actor["role"], permissions: string[] = defaultPermissionsFor(role)): Actor => ({ id: "u1", organizationId: "o1", role, permissions });

describe("can()", () => {
  it("super admin always passes", () => {
    expect(can(actor("SUPER_ADMIN", []), "audit.view")).toBe(true);
  });
  it("super-admin-only permissions are never granted to other roles, even if stored", () => {
    expect(can(actor("ADMIN", ["audit.view", "settings.roles", "users.manage_admins"]), "audit.view")).toBe(false);
    expect(can(actor("ADMIN", ["users.manage_admins"]), "users.manage_admins")).toBe(false);
  });
  it("default grants match the role matrix", () => {
    const admin = actor("ADMIN");
    const user = actor("USER");
    expect(can(admin, "projects.create")).toBe(true);
    expect(can(admin, "projects.view_all")).toBe(false);
    expect(can(user, "tasks.update_assigned")).toBe(true);
    expect(can(user, "tasks.create")).toBe(false);
    expect(can(user, "members.view")).toBe(false);
    expect(can(user, "reports.view")).toBe(false);
    expect(can(user, "reports.own")).toBe(true);
  });
  it("no default grant includes a super-admin-only permission", () => {
    for (const p of PERMISSIONS) if (isSuperAdminOnly(p.key)) expect(p.defaults).toEqual([]);
  });
});
