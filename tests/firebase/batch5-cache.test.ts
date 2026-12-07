import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";

/**
 * Batch 5 — the per-instance task cache is invalidated exactly and never leaks tasks between people.
 * (Reads per screen are in perf.test.ts; this file proves the cache is SAFE, which matters more than fast.)
 */
describe.skipIf(!hasEmulators)("Task cache: exact invalidation and per-person visibility (emulator)", async () => {
  const tasks = await import("@/modules/tasks/service");
  const { getDashboard } = await import("@/modules/dashboard/service");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { measure, installFirestoreMeter } = await import("@/lib/firebase/metrics");
  const { resetFsCache } = await import("@/lib/firebase/store");
  const projects = await import("@/modules/projects/service");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let projectId: string;
  const input = (extra: Record<string, unknown> = {}) => ({ title: "Install panels", projectId, priority: "HIGH", status: "TODO", progress: 0, departmentIds: [], assigneeIds: [], ...extra });

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    projectId = (await projects.createProject(sa, { name: "Tower C", siteAddress: "Plot 1, Pune", description: "x", priority: "MEDIUM", status: "ACTIVE", memberIds: [] })).id;
    installFirestoreMeter(adminDb());
  });

  it("a task write is visible to the very next read on a warm cache, with no manual reset", async () => {
    const a = await tasks.createTask(sa, input({ title: "First task" }));
    expect((await getDashboard(sa)).metrics).toMatchObject({ totalTasks: 1, pendingTasks: 1, completedTasks: 0 });
    await getDashboard(sa); // warm
    const warm = await measure(() => getDashboard(sa));
    expect(warm.reads).toBeLessThan(15); // cache hit: versions doc + small bounded reads

    const b = await tasks.createTask(sa, input({ title: "Second task", dueDate: "2020-01-01" }));
    const d2 = await getDashboard(sa);
    expect(d2.metrics).toMatchObject({ totalTasks: 2, pendingTasks: 2, overdueTasks: 1 });

    await tasks.updateTaskProgress(sa, { taskId: a.id, version: 1, status: "COMPLETED" });
    expect((await getDashboard(sa)).metrics).toMatchObject({ totalTasks: 2, pendingTasks: 1, completedTasks: 1 });

    const { task: current } = await tasks.getTask(sa, b.id);
    await tasks.updateTask(sa, b.id, { version: current.version, data: input({ title: "Second task (renamed)", dueDate: "2099-01-01" }) });
    const after = await tasks.listTasks(sa, {});
    expect(after.rows.find((r) => r.id === b.id)!.title).toBe("Second task (renamed)");
    expect((await getDashboard(sa)).metrics.overdueTasks).toBe(0);
  });

  it("another server instance (empty cache) computes exactly what the warm one shows", async () => {
    for (let i = 0; i < 6; i++) await tasks.createTask(sa, input({ title: `Task ${i}`, ...(i % 2 ? { dueDate: "2020-02-02" } : {}) }));
    const warm = await getDashboard(sa);
    const warmList = (await tasks.listTasks(sa, {})).rows.map((r) => r.id).sort();
    resetFsCache(); // a cold instance
    const cold = await getDashboard(sa);
    expect(cold.metrics).toEqual(warm.metrics);
    expect((await tasks.listTasks(sa, {})).rows.map((r) => r.id).sort()).toEqual(warmList);
    // and both equal the stored documents
    const raw = (await adminDb().collection(`orgs/${orgId}/tasks`).get()).docs.map((d) => d.data());
    expect(warm.metrics.totalTasks).toBe(raw.length);
    expect(warm.metrics.overdueTasks).toBe(raw.filter((t) => t.dueDate && t.dueDate < new Date().toISOString().slice(0, 10) && ["TODO", "IN_PROGRESS", "BLOCKED"].includes(t.status)).length);
  });

  it("the shared cache holds everyone's tasks but each person only ever sees theirs", async () => {
    const worker = await memberSession(sa, "USER");
    const other = await memberSession(sa, "USER");
    const mine = await tasks.createTask(sa, input({ title: "Worker task", assigneeIds: [worker.id], ownerId: worker.id }));
    await tasks.createTask(sa, input({ title: "Other task", assigneeIds: [other.id], ownerId: other.id }));
    await tasks.createTask(sa, input({ title: "Nobody's task" }));
    // Warm the shared cache as the owner (who sees everything he created), then read as the worker.
    expect((await tasks.listTasks(sa, {})).total).toBe(3);
    const seen = await tasks.listTasks(worker.user, {});
    expect(seen.rows.map((r) => r.id)).toEqual([mine.id]);
    const otherSeen = await tasks.listTasks(other.user, {});
    expect(otherSeen.rows.map((r) => r.title)).toEqual(["Other task"]);
    // The worker's dashboard counts only their own task.
    expect((await getDashboard(worker.user)).metrics.totalTasks).toBe(1);
    // A task assigned to the worker later appears for them (and still not for the other person).
    const later = await tasks.createTask(sa, input({ title: "Later task", assigneeIds: [worker.id], ownerId: worker.id }));
    expect((await tasks.listTasks(worker.user, {})).rows.map((r) => r.id).sort()).toEqual([mine.id, later.id].sort());
    expect((await tasks.listTasks(other.user, {})).rows).toHaveLength(1);
    // Direct access to someone else's task is still refused.
    await expect(tasks.getTask(worker.user, (await tasks.listTasks(other.user, {})).rows[0]!.id)).rejects.toThrow();
  });
});
