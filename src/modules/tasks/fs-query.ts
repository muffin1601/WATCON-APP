import "server-only";
import { PRIORITY_RANK, departmentsById, projectsById, usersById, visibleTasks, type TaskNarrowing, type TaskRec } from "@/lib/firebase/masters";
import { by, has, type SortDir } from "@/lib/firebase/store";
import type { Actor } from "@/lib/permissions/definitions";
import { OPEN_STATUSES, startOfToday } from "./rules";
import type { TaskListRow } from "./service.types";
import type { TaskListQuery } from "./validation";

/**
 * Firestore equivalents of `filters.ts` (buildTaskWhere / buildTaskOrderBy) and of the
 * `taskListSelect` row shape — shared by the task register, dashboard and task reports so all
 * of them apply exactly the same scope, filters and ordering.
 */

const DAY_MS = 86_400_000;
const day = (v: string) => new Date(`${v}T00:00:00.000Z`);
const STATUS_RANK = { TODO: 0, IN_PROGRESS: 1, BLOCKED: 2, COMPLETED: 3, CANCELLED: 4 } as const;

/** The cheapest indexed query that covers a filter set (see masters.visibleTasks). */
export function narrowingFor(actor: Actor, q: Partial<TaskListQuery>): TaskNarrowing {
  const withDescription = !!q.q;
  if (q.projectId) return { projectId: q.projectId, withDescription };
  if (q.assigneeId) return { assigneeId: q.assigneeId, withDescription };
  if (q.mine) return { assigneeId: actor.id, withDescription };
  if (q.departmentId) return { departmentId: q.departmentId, withDescription };
  return { withDescription };
}

/** buildTaskWhere as a predicate (the actor's scope is already applied by visibleTasks). */
export function taskFilter(actor: Actor, q: Partial<TaskListQuery>, today: Date = startOfToday()): (t: TaskRec) => boolean {
  return (t) => {
    if (q.projectId && t.projectId !== q.projectId) return false;
    if (q.departmentId && !t.departmentIds.includes(q.departmentId)) return false;
    if (q.assigneeId && !t.assigneeIds.includes(q.assigneeId)) return false;
    if (q.mine && !t.assigneeIds.includes(actor.id)) return false;
    if (q.status?.length && !q.status.includes(t.status)) return false;
    if (q.priority?.length && !q.priority.includes(t.priority)) return false;
    if (q.createdFrom && t.createdAt < day(q.createdFrom)) return false;
    if (q.createdTo && t.createdAt.getTime() >= day(q.createdTo).getTime() + DAY_MS) return false;
    if (q.dueFrom && !(t.dueDate && t.dueDate >= day(q.dueFrom))) return false;
    if (q.dueTo && !(t.dueDate && t.dueDate <= day(q.dueTo))) return false;
    if (q.overdue && !(t.dueDate && t.dueDate < today && OPEN_STATUSES.includes(t.status))) return false;
    if (q.assigned === "assigned" && !t.assigneeIds.length) return false;
    if (q.assigned === "unassigned" && t.assigneeIds.length) return false;
    if (q.q && !(has(t.title, q.q) || has(t.code, q.q) || has(t.description, q.q))) return false;
    return true;
  };
}

/** buildTaskOrderBy as a comparator (nulls last, ties by task code). */
export function taskOrder(sort: TaskListQuery["sort"], dir: TaskListQuery["dir"], projectName: (id: string) => string): (a: TaskRec, b: TaskRec) => number {
  const d = dir as SortDir;
  const tie = (t: TaskRec) => t.code;
  switch (sort) {
    case "dueDate":
      return by((t) => t.dueDate, d, tie);
    case "project":
      return by((t) => projectName(t.projectId), d, tie);
    case "department":
      return by((t) => t.departmentSortKey, d, tie);
    case "assignee":
      return by((t) => t.assigneeSortKey, d, tie);
    case "code":
      return by((t) => t.code, d);
    case "priority":
      return by((t) => PRIORITY_RANK[t.priority], d, tie);
    case "status":
      return by((t) => STATUS_RANK[t.status], d, tie);
    case "title":
      return by((t) => t.title, d, tie);
    default:
      return by((t) => t[sort], d, tie);
  }
}

export type RowContext = { projects: Awaited<ReturnType<typeof projectsById>>; users: Awaited<ReturnType<typeof usersById>>; depts: Awaited<ReturnType<typeof departmentsById>> };

export async function rowContext(orgId: string): Promise<RowContext> {
  const [projects, users, depts] = await Promise.all([projectsById(orgId), usersById(orgId), departmentsById(orgId)]);
  return { projects, users, depts };
}

/** `taskListSelect` row shape. */
export function toListRow(t: TaskRec, ctx: RowContext): TaskListRow {
  const p = ctx.projects.get(t.projectId);
  const owner = t.ownerId ? ctx.users.get(t.ownerId) : undefined;
  return {
    id: t.id,
    code: t.code,
    title: t.title,
    description: t.description,
    status: t.status,
    priority: t.priority,
    progress: t.progress,
    startDate: t.startDate,
    dueDate: t.dueDate,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    completedAt: t.completedAt,
    project: { id: t.projectId, code: p?.code ?? "", name: p?.name ?? "" },
    owner: owner ? { id: owner.id, fullName: owner.fullName } : null,
    departments: t.departmentIds
      .map((id) => ctx.depts.get(id))
      .filter((x) => !!x)
      .map((x) => ({ department: { id: x.id, name: x.name } }))
      .sort((a, b) => a.department.name.localeCompare(b.department.name)),
    assignees: t.assigneeIds
      .map((id) => ctx.users.get(id))
      .filter((x) => !!x)
      .map((x) => ({ user: { id: x.id, fullName: x.fullName } }))
      .sort((a, b) => a.user.fullName.localeCompare(b.user.fullName)),
  };
}

/** Filtered + ordered visible tasks (register, reports). */
export async function queryTasks(actor: Actor, q: Partial<TaskListQuery>, sort: TaskListQuery["sort"] = "dueDate", dir: TaskListQuery["dir"] = "asc") {
  const [tasks, ctx] = await Promise.all([visibleTasks(actor, narrowingFor(actor, q)), rowContext(actor.organizationId)]);
  const rows = tasks.filter(taskFilter(actor, q)).sort(taskOrder(sort, dir, (id) => ctx.projects.get(id)?.name ?? ""));
  return { rows, ctx };
}
