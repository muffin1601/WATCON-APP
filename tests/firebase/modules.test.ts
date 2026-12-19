import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";

/**
 * Batch 2 — Firestore modules through their public services (the same functions pages and
 * server actions call), emulators only.
 */
describe.skipIf(!hasEmulators)("Firestore modules (emulator)", async () => {
  const projects = await import("@/modules/projects/service");
  const tasks = await import("@/modules/tasks/service");
  const departments = await import("@/modules/departments/service");
  const members = await import("@/modules/members/service");
  const parties = await import("@/modules/parties/service");
  const inventory = await import("@/modules/inventory/service");
  const locations = await import("@/modules/inventory/locations");
  const settings = await import("@/modules/settings/service");
  const branding = await import("@/modules/settings/branding");
  const commercial = await import("@/modules/settings/commercial");
  const dashboard = await import("@/modules/dashboard/service");
  const reports = await import("@/modules/reports/service");
  const notifications = await import("@/modules/notifications/service");
  const { adminDb } = await import("@/lib/firebase/admin");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  const projectInput = (name: string, extra: Record<string, unknown> = {}) => ({ name, siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "PLANNING", memberIds: [], ...extra });
  const taskInput = (projectId: string, extra: Record<string, unknown> = {}) => ({ title: "Install panels", projectId, priority: "HIGH", status: "TODO", progress: 0, departmentIds: [], assigneeIds: [], ...extra });

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
  });

  describe("projects & project-level access", () => {
    it("create / list / filter / update members / archive / status history", async () => {
      const p = await projects.createProject(sa, projectInput("Tower A", { startDate: "2026-12-01" }));
      expect(p.code).toBe("PRJ-0001");
      await projects.createProject(sa, projectInput("Bridge B", { status: "ACTIVE" }));
      expect((await projects.listProjects(sa, {})).total).toBe(2);
      expect((await projects.listProjects(sa, { status: "ACTIVE" })).rows.map((r) => r.name)).toEqual(["Bridge B"]);
      expect((await projects.listProjects(sa, { q: "tow" })).rows.map((r) => r.code)).toEqual(["PRJ-0001"]);

      const pm = await memberSession(sa, "PROJECT_MANAGER");
      await projects.updateProject(sa, p.id, projectInput("Tower A1", { managerId: pm.id, memberIds: [pm.id] }));
      const detail = await projects.getProject(sa, p.id);
      expect(detail.project.name).toBe("Tower A1");
      expect(detail.project.manager?.id).toBe(pm.id);
      expect(detail.project.members.map((m) => m.userId)).toEqual([pm.id]);
      expect((await projects.projectTeam(sa, p.id)).manager?.id).toBe(pm.id);

      await projects.addStatusUpdate(sa, { projectId: p.id, body: "Slab cast." });
      const hist = await projects.listStatusUpdates(sa, p.id);
      expect(hist.total).toBe(1);
      expect((await projects.getProject(sa, p.id)).project.statusUpdates[0]!.body).toBe("Slab cast.");

      await projects.setProjectArchived(sa, p.id, true);
      expect((await projects.listProjects(sa, {})).total).toBe(1);
      expect((await projects.listProjects(sa, { archived: "only" })).rows[0]!.id).toBe(p.id);
      await expect(projects.addStatusUpdate(sa, { projectId: p.id, body: "After archive" })).rejects.toThrow(/Archived/);
      const activity = await projects.projectActivity(sa, p.id);
      expect(activity.some((a) => a.text.includes("Archived"))).toBe(true);
    });

    it("employees see only projects they manage, joined, or have tasks in", async () => {
      const p1 = await projects.createProject(sa, projectInput("Visible"));
      const p2 = await projects.createProject(sa, projectInput("Hidden"));
      const emp = await memberSession(sa, "USER");
      expect((await projects.listProjects(emp.user, {})).total).toBe(0);
      await expect(projects.getProject(emp.user, p2.id)).rejects.toThrow(/not found/);

      // A task assignment makes the project visible (and removing it hides it again).
      const t = await tasks.createTask(sa, taskInput(p1.id, { assigneeIds: [emp.id], ownerId: emp.id }));
      expect((await projects.listProjects(emp.user, {})).rows.map((r) => r.id)).toEqual([p1.id]);
      const full = await tasks.getTask(sa, t.id);
      await tasks.updateTask(sa, t.id, { version: full.task.version, data: taskInput(p1.id, { assigneeIds: [] }) });
      expect((await projects.listProjects(emp.user, {})).total).toBe(0);

      // Membership grants visibility but not management for a plain user.
      const pm = await memberSession(sa, "PROJECT_MANAGER");
      await projects.updateProject(sa, p2.id, projectInput("Hidden", { memberIds: [pm.id] }));
      expect((await projects.getProject(pm.user, p2.id)).capabilities.canEdit).toBe(true);
      await expect(projects.updateProject(pm.user, p1.id, projectInput("Nope"))).rejects.toThrow(/not found/);
      // VIEWER has projects.view_all.
      const viewer = await memberSession(sa, "VIEWER");
      expect((await projects.listProjects(viewer.user, {})).total).toBe(2);
      await expect(projects.createProject(viewer.user, projectInput("x"))).rejects.toThrow(/permission/);
    });
  });

  describe("tasks", () => {
    it("create, filter, sort, optimistic concurrency, assignee progress, comments, notifications", async () => {
      const p = await projects.createProject(sa, projectInput("Site"));
      const dep = await departments.createDepartment(sa, { name: "Electrical" });
      const a = await memberSession(sa, "USER");
      const b = await memberSession(sa, "USER");
      const t1 = await tasks.createTask(sa, taskInput(p.id, { title: "Cable tray", assigneeIds: [a.id], ownerId: a.id, departmentIds: [dep.id], dueDate: "2020-01-10" }));
      const t2 = await tasks.createTask(sa, taskInput(p.id, { title: "Lighting", priority: "LOW", dueDate: "2099-01-01" }));
      expect(t1.code).toBe("TSK-00001");
      expect(t2.code).toBe("TSK-00002");

      expect((await tasks.listTasks(sa, { projectId: p.id })).total).toBe(2);
      expect((await tasks.listTasks(sa, { overdue: "1" })).rows.map((r) => r.id)).toEqual([t1.id]);
      expect((await tasks.listTasks(sa, { departmentId: dep.id })).rows.map((r) => r.id)).toEqual([t1.id]);
      expect((await tasks.listTasks(sa, { assigned: "unassigned" })).rows.map((r) => r.id)).toEqual([t2.id]);
      expect((await tasks.listTasks(sa, { q: "LIGHT" })).rows.map((r) => r.id)).toEqual([t2.id]);
      expect((await tasks.listTasks(sa, { sort: "priority", dir: "desc" })).rows.map((r) => r.id)).toEqual([t1.id, t2.id]);
      expect((await tasks.listTasks(sa, { sort: "assignee" })).rows.map((r) => r.id)).toEqual([t1.id, t2.id]); // unassigned last

      // Assignee sees only their task and may update its progress; a non-assignee may not.
      expect((await tasks.listTasks(a.user, {})).rows.map((r) => r.id)).toEqual([t1.id]);
      const v1 = (await tasks.getTask(a.user, t1.id)).task.version;
      const upd = await tasks.updateTaskProgress(a.user, { taskId: t1.id, version: v1, progress: 40, status: "IN_PROGRESS" });
      expect(upd.progress).toBe(40);
      await expect(tasks.updateTaskProgress(a.user, { taskId: t1.id, version: v1, progress: 50 })).rejects.toThrow(/changed by someone else/);
      await expect(tasks.getTask(b.user, t1.id)).rejects.toThrow(/not found/);
      await expect(tasks.updateTaskProgress(a.user, { taskId: t1.id, version: v1 + 1, status: "CANCELLED" })).rejects.toThrow(/manager/);

      await tasks.addComment(a.user, { taskId: t1.id, body: "Started." });
      const detail = await tasks.getTask(sa, t1.id);
      expect(detail.task.comments.map((c) => c.body)).toEqual(["Started."]);
      expect(detail.task.activity.map((x) => x.action)).toEqual(expect.arrayContaining(["CREATED", "STATUS_CHANGED", "PROGRESS_CHANGED", "COMMENT_ADDED"]));
      const inbox = await notifications.listNotifications(a.id, orgId);
      expect(inbox.items.map((n) => n.type)).toContain("task.assigned");
      expect(inbox.unread).toBeGreaterThan(0);
      await notifications.markAllRead(a.id, orgId);
      expect((await notifications.listNotifications(a.id, orgId)).unread).toBe(0);
      expect((await notifications.listNotifications(sa.id, orgId)).items.map((n) => n.type)).toContain("task.comment");

      // Manager update with stale version fails; with the current version succeeds and completes.
      await expect(tasks.updateTask(sa, t1.id, { version: 1, data: taskInput(p.id, { title: "Stale edit" }) })).rejects.toThrow(/changed by someone else/);
      await tasks.updateTask(sa, t1.id, { version: detail.task.version, data: taskInput(p.id, { title: "Cable tray done", status: "COMPLETED", progress: 100, assigneeIds: [a.id, b.id], ownerId: a.id }) });
      const done = await tasks.getTask(sa, t1.id);
      expect(done.task.status).toBe("COMPLETED");
      expect(done.task.completedAt).not.toBeNull();
      expect(done.task.assignees).toHaveLength(2);
    });

    it("task reports + WhatsApp share text respect access", async () => {
      const p = await projects.createProject(sa, projectInput("Report site"));
      const emp = await memberSession(sa, "USER", { whatsappNumber: "98765 43210" });
      await tasks.createTask(sa, taskInput(p.id, { title: "Mine", assigneeIds: [emp.id], ownerId: emp.id }));
      await tasks.createTask(sa, taskInput(p.id, { title: "Not mine" }));
      const project = await reports.getReport(sa, { type: "project", id: p.id });
      expect(project.tasks).toHaveLength(2);
      const own = await reports.getReport(emp.user, { type: "member", id: emp.id });
      expect(own.tasks.map((t) => t.title)).toEqual(["Mine"]);
      expect(own.whatsappPhone).toBe("98765 43210");
      expect(reports.reportWhatsAppText(own)).toContain("Mine");
      await expect(reports.getReport(emp.user, { type: "project", id: p.id })).rejects.toThrow(/permission/);
    });
  });

  describe("departments & team members", () => {
    it("case-insensitive unique names, membership, primary department, counts, member search", async () => {
      const d1 = await departments.createDepartment(sa, { name: "Civil" });
      await expect(departments.createDepartment(sa, { name: "  CIVIL " })).rejects.toThrow(/already exists/);
      const d2 = await departments.createDepartment(sa, { name: "Plumbing" });
      const m = await memberSession(sa, "USER", { primaryDepartmentId: d1.id, designation: "Foreman" });
      await departments.addDepartmentMember(sa, { departmentId: d2.id, userId: m.id });
      await expect(departments.addDepartmentMember(sa, { departmentId: d2.id, userId: m.id })).rejects.toThrow(/already a member/);
      let profile = (await members.getMember(sa, m.id)).member;
      expect(profile.departmentMembership.map((x) => x.department.name)).toEqual(["Civil", "Plumbing"]);
      await departments.removeDepartmentMember(sa, { departmentId: d1.id, userId: m.id });
      profile = (await members.getMember(sa, m.id)).member;
      expect(profile.primaryDepartmentId).toBe(d2.id);

      await departments.updateDepartment(sa, d2.id, { name: "Plumbing & Drainage", headId: m.id });
      const list = await departments.listDepartments(sa, { q: "drain" });
      expect(list.rows[0]!.head?.id).toBe(m.id);
      expect(list.rows[0]!.memberCount).toBe(1);
      await departments.createDepartment(sa, { name: "Plumbing" }); // old name released on rename
      await departments.setDepartmentStatus(sa, d1.id, "INACTIVE");
      expect((await departments.listDepartmentOptions(sa, { activeOnly: true })).map((d) => d.name)).not.toContain("Civil");

      expect((await members.listMembers(sa, { q: "foreman" })).rows.map((r) => r.id)).toEqual([m.id]);
      expect((await members.listMembers(sa, { departmentId: d2.id })).total).toBe(1);
      expect((await members.listMembers(sa, { role: "SUPER_ADMIN" })).total).toBe(1);
      // A plain user only sees themself.
      expect((await members.listMembers(m.user, {})).rows.map((r) => r.id)).toEqual([m.id]);
      expect((await members.listMemberOptions(sa)).length).toBe(2);
    });
  });

  describe("clients & suppliers", () => {
    it("create, duplicate name / GSTIN guard, update with release, filters, options", async () => {
      const c = await parties.createParty(sa, { name: "Acme Builders", isClient: true, gstin: "27AAPFU0939F1ZV", creditLimit: "250000.50", paymentTermsDays: 30 });
      await expect(parties.createParty(sa, { name: "ACME builders", isSupplier: true })).rejects.toThrow(/already exists/);
      await expect(parties.createParty(sa, { name: "Other", isSupplier: true, gstin: "27AAPFU0939F1ZV" })).rejects.toThrow(/GSTIN/);
      const s = await parties.createParty(sa, { name: "Steel Supply", isSupplier: true, tdsSection: "194C", tdsRate: "2" });
      const got = await parties.getParty(sa, c.id);
      expect(got.creditLimit).toBe("250000.50");
      expect(got.stateCode).toBe("27");
      expect((await parties.getParty(sa, s.id)).tdsRate).toBe("2.00");
      expect((await parties.listParties(sa, { type: "supplier" })).rows.map((r) => r.id)).toEqual([s.id]);
      expect((await parties.partyOptions(sa, "client")).map((p) => p.id)).toEqual([c.id]);
      await parties.updateParty(sa, c.id, { name: "Acme Infra", isClient: true });
      await parties.createParty(sa, { name: "Acme Builders", isClient: true, gstin: "27AAPFU0939F1ZV" }); // name + GSTIN released
      const emp = await memberSession(sa, "USER");
      await expect(parties.listParties(emp.user, {})).rejects.toThrow(/permission/);
    });
  });

  describe("items, brands, categories, locations", () => {
    it("auto / manual codes, case-insensitive duplicates, multiple brands per item, categories, brand search", async () => {
      const auto = await inventory.createItem(sa, { name: "Copper cable 2.5mm", unit: "Mtr", category: "Electrical" });
      expect(auto.code).toBe("ITM-0001");
      await inventory.createItem(sa, { code: "pvc-01", name: "PVC pipe", unit: "Nos", category: "Plumbing" });
      await expect(inventory.createItem(sa, { code: "PVC-01", name: "Dup", unit: "Nos" })).rejects.toThrow(/already exists/);
      const b1 = await inventory.createBrand(sa, { name: "Havells" });
      const b2 = await inventory.createBrand(sa, { name: "Polycab" });
      await expect(inventory.createBrand(sa, { name: "havells" })).rejects.toThrow(/already exists/);
      const l1 = await inventory.linkBrand(sa, { itemId: auto.id, brandId: b1.id });
      await inventory.linkBrand(sa, { itemId: auto.id, brandId: b2.id });
      await expect(inventory.linkBrand(sa, { itemId: auto.id, brandId: b1.id })).rejects.toThrow(/already linked/);
      await expect(inventory.linkBrand(sa, { itemId: auto.id, brandId: b1.id, openingQty: "5" })).rejects.toThrow();

      const item = await inventory.getItem(sa, auto.id);
      expect(item.positions.map((p) => p.brand.name)).toEqual(["Havells", "Polycab"]);
      expect((await inventory.listItems(sa, { q: "polycab" })).rows.map((r) => r.id)).toEqual([auto.id]);
      expect((await inventory.listItems(sa, { category: "ELECTRICAL" })).rows[0]!.brandCount).toBe(2);
      expect(await inventory.listItemCategories(sa)).toEqual(["Electrical", "Plumbing"]);
      expect((await inventory.listBrands(sa, {})).rows.find((b) => b.id === b1.id)!.itemCount).toBe(1);

      await inventory.unlinkBrand(sa, l1.id);
      expect((await inventory.getItem(sa, auto.id)).positions).toHaveLength(1);
      await inventory.updateBrand(sa, b1.id, { name: "Havells India" });
      await inventory.createBrand(sa, { name: "Havells" }); // released by rename
      await inventory.setItemStatus(sa, auto.id, "INACTIVE");
      expect((await inventory.listItems(sa, { status: "ACTIVE" })).total).toBe(1);
    });

    it("system locations, warehouse / site locations, one site store per project", async () => {
      const opts = await locations.listLocationOptions(sa);
      // "Direct supply" (supplier → client site) is a pass-through location: its balance is always zero.
      expect(opts.map((l) => l.code)).toEqual(["WH-MAIN", "DIRECT", "TRANSIT", "QC-HOLD"]);
      await locations.listLocationOptions(sa); // idempotent
      expect((await locations.listLocations(sa)).length).toBe(4);
      const wh = await locations.createLocation(sa, { name: "Head Office Store", type: "WAREHOUSE", address: "Pune" });
      const p = await projects.createProject(sa, projectInput("Site Z"));
      await locations.createLocation(sa, { name: "Site Z store", type: "SITE", projectId: p.id });
      await expect(locations.createLocation(sa, { name: "Second", type: "SITE", projectId: p.id })).rejects.toThrow(/already has a site store/);
      await locations.updateLocation(sa, wh.id, { name: "HO Store", status: "INACTIVE" });
      const main = (await locations.listLocations(sa)).find((l) => l.code === "WH-MAIN")!;
      await expect(locations.updateLocation(sa, main.id, { name: "Main store", status: "INACTIVE" })).rejects.toThrow(/System locations/);
      // Batch 3: the stock engine runs on Firestore (empty ledger for a fresh org).
      expect((await inventory.getLedger(sa, {})).total).toBe(0);
    });
  });

  describe("company settings, roles, audit, dashboard", () => {
    it("company profile, letterhead, commercial settings, numbering, approval limits, audit log", async () => {
      await settings.updateCompany(sa, { name: "Watcon Engineering", address: "Pune" });
      expect((await settings.getOrganization(orgId)).name).toBe("Watcon Engineering");
      await branding.updateBranding(sa, { website: "watcon.example", bankIfsc: "HDFC0001234" });
      expect((await branding.getBranding(orgId)).bankIfsc).toBe("HDFC0001234");
      await commercial.updateCommercialSettings(sa, { gstin: "27AAPFU0939F1ZV", enforceSegregation: false, allowReceiptOnUnapprovedPo: false, billMatchMode: "TWO_WAY", receiptTolerancePct: "2.5", rateTolerancePct: "0" });
      await commercial.updateSeries(sa, { docType: "PO", prefix: "WPO", width: 5, includeFiscalYear: true });
      await expect(commercial.updateSeries(sa, { docType: "SO", prefix: "WPO", width: 4, includeFiscalYear: true })).rejects.toThrow(/prefix/);
      await commercial.setApprovalLimit(sa, { roleKey: "PURCHASE", docType: "PO", maxAmount: "500000" });
      const admin = await commercial.getCommercialAdmin(sa);
      expect(admin.settings.stateCode).toBe("27");
      expect(admin.settings.receiptTolerancePct).toBe("2.50");
      expect(admin.series.find((s) => s.docType === "PO")!.prefix).toBe("WPO");
      expect(admin.limits).toEqual([{ roleKey: "PURCHASE", docType: "PO", maxAmount: "500000.00" }]);
      await commercial.setApprovalLimit(sa, { roleKey: "PURCHASE", docType: "PO", maxAmount: "" });
      expect((await commercial.getCommercialAdmin(sa)).limits).toEqual([]);

      const matrix = await settings.getRoleMatrix(orgId);
      expect(matrix.roles.find((r) => r.key === "SUPER_ADMIN")!.granted).toContain("settings.roles");
      const logs = await settings.listAuditLogs(sa, { entityType: "settings" });
      expect(logs.total).toBeGreaterThanOrEqual(4);
      expect((await settings.listAuditLogs(sa, { q: "numbering" })).rows.length).toBe(1);
      const emp = await memberSession(sa, "ADMIN");
      await expect(settings.listAuditLogs(emp.user, {})).rejects.toThrow(/permission/);
      await expect(settings.updateCompany(emp.user, { name: "Hack" })).rejects.toThrow(/permission/);
    });

    it("dashboard figures are scoped to the actor", async () => {
      const p = await projects.createProject(sa, projectInput("Dash", { status: "ACTIVE" }));
      const emp = await memberSession(sa, "USER");
      await tasks.createTask(sa, taskInput(p.id, { assigneeIds: [emp.id], ownerId: emp.id, dueDate: "2020-01-01" }));
      await tasks.createTask(sa, taskInput(p.id, { title: "Other" }));
      const mine = await dashboard.getDashboard(emp.user);
      expect(mine.metrics.totalTasks).toBe(1);
      expect(mine.metrics.overdueTasks).toBe(1);
      expect(mine.myTasks).toHaveLength(1);
      expect(mine.metrics.totalMembers).toBeNull();
      const all = await dashboard.getDashboard(sa);
      expect(all.metrics.totalTasks).toBe(2);
      expect(all.metrics.activeProjects).toBe(1);
      expect(all.activity.length).toBeGreaterThan(0);
    });
  });

  it("writes every business record under its organisation with an audit trail", async () => {
    await projects.createProject(sa, projectInput("Audit me"));
    const audit = await adminDb().collection(`orgs/${orgId}/auditLog`).where("entityType", "==", "project").get();
    expect(audit.size).toBe(1);
    expect(audit.docs[0]!.get("actorId")).toBe(sa.id);
  });
});
