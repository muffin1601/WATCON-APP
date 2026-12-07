import "server-only";
import { PRIORITY_RANK, departmentsById, memberVisible, projectVisible, projectsById, usersById, visibleTasks } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { by, col, toDateReq } from "@/lib/firebase/store";
import { can } from "@/lib/permissions/definitions";
import { OPEN_STATUSES, startOfToday } from "@/modules/tasks/rules";
import { rowContext, toListRow } from "@/modules/tasks/fs-query";
import { taskCountsByProject } from "@/modules/projects/service";
import type { Api } from "./service.types";

/** Dashboard on Firestore. */
export const getDashboard: Api["getDashboard"] = async (actor) => {
  const today = startOfToday();
  const [projects, users, depts, tasks, ctx] = await Promise.all([projectsById(actor.organizationId), usersById(actor.organizationId), departmentsById(actor.organizationId), visibleTasks(actor), rowContext(actor.organizationId)]);
  const visibleProjects = [...projects.values()].filter((p) => projectVisible(actor, p) && !p.archivedAt);
  const pc = (s: string) => visibleProjects.filter((p) => p.status === s).length;
  const tc = (s: string) => tasks.filter((t) => t.status === s).length;
  const open = tasks.filter((t) => OPEN_STATUSES.includes(t.status));
  const overdue = open.filter((t) => t.dueDate && t.dueDate < today);
  const recentProjects = visibleProjects.sort(by((p) => p.updatedAt, "desc")).slice(0, 6);
  const myTasks = open.filter((t) => t.assigneeIds.includes(actor.id)).sort((a, b) => by((t: typeof a) => t.dueDate, "asc")(a, b) || PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]).slice(0, 8);
  const overdueTasks = [...overdue].sort((a, b) => by((t: typeof a) => t.dueDate, "asc")(a, b) || PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]).slice(0, 8);

  // Latest org activity (bounded read), limited to tasks this actor can see.
  const visible = new Map(tasks.map((t) => [t.id, t]));
  // Read newest-first in small pages and stop at 12 visible events (was: always 200 documents). People who see few tasks
  // may need more pages; the old 200-event ceiling is kept.
  const eventDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (let fetched = 0; fetched < 200 && eventDocs.filter((e) => visible.has(e.get("taskId"))).length < 12; ) {
    const want = fetched === 0 ? 30 : 70;
    const base = col(actor.organizationId, COL.taskActivity).orderBy("createdAt", "desc");
    const page = await (cursor ? base.startAfter(cursor) : base).limit(want).get();
    eventDocs.push(...page.docs);
    fetched += page.size;
    cursor = page.docs[page.docs.length - 1];
    if (page.size < want) break; // no more events
  }
  const activity = eventDocs
    .filter((e) => visible.has(e.get("taskId")))
    .slice(0, 12)
    .map((e) => {
      const t = visible.get(e.get("taskId"))!;
      const u = users.get(e.get("actorId"));
      return {
        id: e.id,
        taskId: t.id,
        actorId: e.get("actorId") as string,
        action: e.get("action"),
        fromValue: e.get("fromValue") ?? null,
        toValue: e.get("toValue") ?? null,
        createdAt: toDateReq(e.get("createdAt")),
        actor: { fullName: u?.fullName ?? "Unknown" },
        task: { id: t.id, code: t.code, title: t.title, project: { name: projects.get(t.projectId)?.name ?? "" } },
      };
    });
  const counts = await taskCountsByProject(actor, recentProjects.map((p) => p.id));

  return {
    metrics: {
      totalProjects: visibleProjects.length,
      activeProjects: pc("ACTIVE"),
      completedProjects: pc("COMPLETED"),
      totalTasks: tasks.length,
      pendingTasks: tc("TODO") + tc("BLOCKED"),
      inProgressTasks: tc("IN_PROGRESS"),
      completedTasks: tc("COMPLETED"),
      overdueTasks: overdue.length,
      totalDepartments: [...depts.values()].filter((d) => d.status === "ACTIVE").length,
      totalMembers: can(actor, "members.view") ? [...users.values()].filter((u) => memberVisible(actor, u) && u.status === "ACTIVE").length : null,
    },
    recentProjects: recentProjects.map((p) => ({ id: p.id, code: p.code, name: p.name, siteAddress: p.siteAddress, status: p.status, updatedAt: p.updatedAt, counts: counts.get(p.id) ?? { total: 0, completed: 0, cancelled: 0, open: 0, progress: 0, taskProgress: 0, progressBasis: "tasks" as const, delivery: null } })),
    myTasks: myTasks.map((t) => toListRow(t, ctx)),
    overdueTasks: overdueTasks.map((t) => toListRow(t, ctx)),
    activity,
    quickActions: {
      createProject: can(actor, "projects.create"),
      createTask: can(actor, "tasks.create"),
      addDepartment: can(actor, "departments.manage"),
      addMember: can(actor, "members.manage"),
    },
  } as Awaited<ReturnType<Api["getDashboard"]>>;
};
