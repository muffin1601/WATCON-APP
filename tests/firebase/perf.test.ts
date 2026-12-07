import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { hasEmulators, pngBytes } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { seedConfirmedSo, seedStock, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 5 — MEASURED Firestore usage of the screens that matter, on a seeded organisation
 * (400 tasks, 500 project files, 200 notifications, a confirmed Sales Order with stock, requirements and reservations).
 *
 * Reads / writes / round trips are exactly what Google bills; milliseconds are emulator time (no network) and only
 * meaningful relative to each other. The table is printed, written to PERF_OUT when set, and the budgets below fail
 * the build if a screen starts reading more than it should.
 *
 *   PERF_OUT=perf.json npm run test:firebase -- tests/firebase/perf.test.ts
 */
describe.skipIf(!hasEmulators)("Firestore usage per screen (emulator, measured)", async () => {
  const { measure, installFirestoreMeter, estimateUsd } = await import("@/lib/firebase/metrics");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { resetFsCache } = await import("@/lib/firebase/store");
  const tasks = await import("@/modules/tasks/service");
  const docs = await import("@/modules/documents/attachments");
  const { getDashboard } = await import("@/modules/dashboard/service");
  const { getShellData } = await import("@/modules/settings/shell");
  const ws = await import("@/modules/insights/workspace");
  const planning = await import("@/modules/planning/service");
  const locations = await import("@/modules/inventory/locations");
  const acc = await import("@/modules/insights/project-accounts");
  const account = await import("@/modules/sales/client-account");
  const notifications = await import("@/modules/notifications/service");
  const projectsSvc = await import("@/modules/projects/service");
  const { validateSessionToken } = await import("@/modules/auth/service");
  const { Timestamp } = await import("firebase-admin/firestore");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let token: string;
  let orgId: string;
  let c: Commercial;
  let soId: string;
  const rows: { screen: string; reads: number; writes: number; calls: number; ms: number }[] = [];

  async function bulk(path: string, n: number, make: (i: number) => Record<string, unknown>) {
    const w = adminDb().bulkWriter();
    for (let i = 0; i < n; i++) void w.create(adminDb().doc(`${path}/${randomUUID()}`), make(i));
    await w.close();
  }

  beforeAll(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    const s = await signIn("owner", install.admin.password);
    sa = s.user;
    token = s.token;
    c = await setupCommercial(sa);
    const so = await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100", rate: "150" }, { itemBrandId: c.ib.pipeFinolex, quantity: "50", rate: "80" }] });
    soId = so.id;
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "40" });
    // 400 tasks in the exact document shape createTask writes (bulk: creating them one transaction at a time on the
    // shared task-code counter takes minutes). Summary counters, where they exist, are then rebuilt from the documents.
    const statuses = [["TODO", 0], ["IN_PROGRESS", 40], ["BLOCKED", 10], ["COMPLETED", 100]] as const;
    const rank = { LOW: 1, MEDIUM: 2, HIGH: 3 } as const;
    await bulk(`orgs/${orgId}/tasks`, 400, (i) => {
      const [status, progress] = statuses[i % 4]!;
      const priority = (["LOW", "MEDIUM", "HIGH"] as const)[i % 3]!;
      const assigned = i % 2 === 1;
      return { organizationId: orgId, code: `TASK-${String(i + 1).padStart(5, "0")}`, title: `Task ${i}`, titleLower: `task ${i}`, description: null, projectId: i % 5 === 0 ? c.projectB.id : c.projectA.id, startDate: null, dueDate: i % 3 === 0 ? "2026-11-01" : i % 3 === 1 ? "2027-06-01" : null, priority, priorityRank: rank[priority], status, progress, completedAt: status === "COMPLETED" ? Timestamp.now() : null, ownerId: assigned ? sa.id : null, createdById: sa.id, version: 1, departmentIds: [], departmentAssignedAt: {}, assigneeIds: assigned ? [sa.id] : [], assignees: assigned ? [{ userId: sa.id, assignedById: sa.id, assignedAt: Timestamp.now() }] : [], viewerIds: [sa.id], departmentSortKey: null, assigneeSortKey: assigned ? "owner admin" : null, createdAt: Timestamp.fromMillis(1_760_000_000_000 + i * 1000), updatedAt: Timestamp.fromMillis(1_760_000_000_000 + i * 1000) };
    });
    // The bulk insert bypassed the app, so tell every cache the tasks changed (what a real task write does in its transaction).
    await adminDb().doc(`orgs/${orgId}/meta/versions`).set({ tasks: (await import("firebase-admin/firestore")).FieldValue.increment(1) }, { merge: true });
    resetFsCache();
    await bulk(`orgs/${orgId}/attachments`, 500, (i) => ({ entityType: i % 5 === 0 ? "grn" : "project", entityId: c.projectA.id, projectId: c.projectA.id, category: i % 2 ? "MATERIAL_PHOTO" : "QUOTATION", fileName: `f${i}.png`, mimeType: "image/png", sizeBytes: 10, sha256: "x", storagePath: "x", version: 1, previousVersionId: null, locked: false, deleted: false, superseded: false, verificationStatus: "PENDING", uploadedById: sa.id, createdAt: Timestamp.fromMillis(1_760_000_000_000 + i * 1000) }));
    await bulk(`orgs/${orgId}/notifications`, 200, (i) => ({ userId: sa.id, type: "x", title: "n", body: "b", link: "/", readAt: i < 120 ? null : Timestamp.now(), createdAt: Timestamp.fromMillis(1_760_000_000_000 + i * 1000) }));
    installFirestoreMeter(adminDb());
  }, 180_000);

  /** Measures a warm call (master data cached, as on a running server instance). */
  async function screen(name: string, fn: () => Promise<unknown>, opts: { cold?: boolean } = {}) {
    if (opts.cold) resetFsCache();
    else await fn(); // prime the per-instance master-data cache
    const m = await measure(fn);
    rows.push({ screen: name, reads: m.reads, writes: m.writes, calls: m.calls, ms: m.ms });
    return m;
  }

  it("meter is calibrated against known operations", async () => {
    const d = adminDb();
    const a = await measure(() => d.doc(`orgs/${orgId}`).get());
    expect(a).toMatchObject({ reads: 1, calls: 1 });
    const q = await measure(() => d.collection(`orgs/${orgId}/notifications`).limit(7).get());
    expect(q.reads).toBe(7);
    const n = await measure(() => d.collection(`orgs/${orgId}/notifications`).count().get());
    expect(n.reads).toBe(1);
    const g = await measure(() => d.getAll(d.doc(`orgs/${orgId}`), d.doc(`orgs/${orgId}/settings/org`), d.doc(`orgs/${orgId}/settings/none`)));
    expect(g.reads).toBe(3);
    const t = await measure(() => d.runTransaction(async (tx) => { await tx.get(d.doc(`orgs/${orgId}`)); tx.set(d.doc(`orgs/${orgId}/meter-test/1`), { a: 1 }); }));
    expect(t).toMatchObject({ reads: 1, writes: 1 });
  });

  it("measures the screens", async () => {
    await screen("Sign-in session check (every request)", () => validateSessionToken(token));
    await screen("App shell: company name + unread count (every page)", () => getShellData(orgId, sa.id));
    await screen("Dashboard (warm)", () => getDashboard(sa));
    await screen("Dashboard (cold instance)", () => getDashboard(sa), { cold: true });
    await screen("Tasks list, page 1", () => tasks.listTasks(sa, {}));
    await screen("Project header: getProject", () => projectsSvc.getProject(sa, c.projectA.id));
    await screen("Project tabs: document counts", () => ws.projectDocCounts(sa, c.projectA.id));
    await screen("Project overview: command centre", () => ws.projectCommandCenter(sa, c.projectA.id));
    await screen("Project Documents tab, page 1", () => docs.listProjectDocuments(sa, c.projectA.id, {}));
    await screen("Attachments panel of one record", () => docs.listAttachments(sa, "project", c.projectA.id));
    await screen("Material planning (one project)", () => planning.getMrp(sa, { projectId: c.projectA.id }));
    await screen("Stock reservations list", () => locations.listReservations(sa, {}));
    await screen("Project accounts dashboard", () => acc.projectAccountsDashboard(sa, c.projectA.id));
    await screen("Client account (financial summary of an SO)", () => account.clientAccount(sa, { projectId: c.projectA.id, soId }));
    await screen("Notifications bell", () => notifications.listNotifications(sa.id, orgId));

    const w = Math.max(...rows.map((r) => r.screen.length));
    const line = (r: (typeof rows)[number]) => `${r.screen.padEnd(w)}  ${String(r.reads).padStart(6)}  ${String(r.writes).padStart(5)}  ${String(r.calls).padStart(5)}  ${String(r.ms).padStart(8)}  $${estimateUsd(r).toFixed(6)}`;
    console.log(`\n${"Screen".padEnd(w)}  ${"reads".padStart(6)}  ${"writes".padStart(5)}  ${"calls".padStart(5)}  ${"ms(emu)".padStart(8)}  est. cost/view\n${rows.map(line).join("\n")}\n`);
    if (process.env.PERF_OUT) writeFileSync(process.env.PERF_OUT, JSON.stringify(rows, null, 2));

    // Budgets — a screen that grows past these is a regression (set after the Batch 5 optimisations).
    const reads = (name: string) => rows.find((r) => r.screen.startsWith(name))!.reads;
    expect(reads("Sign-in session check")).toBeLessThanOrEqual(3);
    expect(reads("App shell")).toBeLessThanOrEqual(3);
    // Measured after Batch 5 (400 tasks / 500 files / 200 notifications) with ~25% headroom.
    expect(reads("Dashboard (warm)")).toBeLessThanOrEqual(15);
    expect(reads("Tasks list")).toBeLessThanOrEqual(8);
    expect(reads("Project header")).toBeLessThanOrEqual(8);
    expect(reads("Project Documents tab")).toBeLessThanOrEqual(45);
    expect(reads("Material planning")).toBeLessThanOrEqual(18);
    expect(reads("Stock reservations")).toBeLessThanOrEqual(10);
    expect(reads("Notifications bell")).toBeLessThanOrEqual(22);
    void pngBytes;
  }, 180_000);
});
