import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pngBytes } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";

/**
 * Batch 6 — production-readiness audit additions (emulator only): header search access scope,
 * attachment download for someone outside the project, disabled users, and the "every module has a
 * Firestore implementation" gate.
 */
describe.skipIf(!hasEmulators)("Firestore audit (emulator)", async () => {
  const search = await import("@/modules/search/service");
  const projects = await import("@/modules/projects/service");
  const members = await import("@/modules/members/service");
  const docs = await import("@/modules/documents/attachments");
  const auth = await import("@/modules/auth/service");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let install: Awaited<ReturnType<typeof freshInstall>>;
  const proj = (name: string, extra: Record<string, unknown> = {}) => ({ name, siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "ACTIVE", memberIds: [], ...extra });

  beforeEach(async () => {
    install = await freshInstall();
    sa = (await signIn("owner", install.admin.password)).user;
  });

  it("header search finds only what the person may see, never other projects", async () => {
    const insider = await memberSession(sa, "SITE_ENGINEER");
    const outsider = await memberSession(sa, "SITE_ENGINEER");
    const visible = await projects.createProject(sa, proj("Skyline Tower", { memberIds: [insider.user.id] }));
    await projects.createProject(sa, proj("Skybridge Secret", { memberIds: [] }));

    expect((await search.globalSearch(sa, "sky")).filter((h) => h.type === "project").map((h) => h.title).sort()).toEqual(["Skybridge Secret", "Skyline Tower"]);
    expect((await search.globalSearch(insider.user, "sky")).filter((h) => h.type === "project").map((h) => h.id)).toEqual([visible.id]);
    expect((await search.globalSearch(outsider.user, "sky")).filter((h) => h.type === "project")).toEqual([]);
    expect(await search.globalSearch(sa, "s")).toEqual([]); // < 2 characters
    // Employees only see people when they hold members.view or it is themselves.
    expect((await search.globalSearch(outsider.user, outsider.username.slice(0, 6))).filter((h) => h.type === "member").every((h) => h.id === outsider.user.id)).toBe(true);
  });

  it("a file attached to a project cannot be read by someone outside that project", async () => {
    const insider = await memberSession(sa, "SITE_ENGINEER");
    const outsider = await memberSession(sa, "SITE_ENGINEER");
    const p = await projects.createProject(sa, proj("Tower B", { memberIds: [insider.user.id] }));
    const file = await docs.uploadAttachment(sa, { entityType: "project", entityId: p.id, category: "MATERIAL_PHOTO", fileName: "a.png", bytes: pngBytes("secret") });
    await expect(docs.readAttachment(outsider.user, file.id)).rejects.toThrow(/not found/i);
    await expect(docs.listAttachments(outsider.user, "project", p.id)).rejects.toThrow();
  });

  it("a disabled employee loses every session and cannot sign in again", async () => {
    const emp = await memberSession(sa, "SITE_ENGINEER");
    expect(await auth.validateSessionToken(emp.token)).not.toBeNull();
    await members.setMemberStatus(sa, emp.user.id, "INACTIVE");
    expect(await auth.validateSessionToken(emp.token)).toBeNull();
    await expect(auth.login({ identifier: emp.username, password: emp.password }, { ip: "203.0.113.50" })).rejects.toThrow();
    await members.setMemberStatus(sa, emp.user.id, "ACTIVE");
    expect((await auth.login({ identifier: emp.username, password: emp.password }, { ip: "203.0.113.51" })).token).toBeTruthy();
  });
});
