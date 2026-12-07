import "server-only";
import { FieldValue, type Transaction } from "firebase-admin/firestore";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, zodFieldErrors } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { PRIORITY_RANK, departmentsById, projectManageable, projectsById, taskManageable, taskVisible, toTask, usersById, type TaskRec } from "@/lib/firebase/masters";
import { COL, SUB } from "@/lib/firebase/paths";
import { allocateCode, auditTx, col, lower, newId, nowTs, paginate, ref, toDateReq, touch } from "@/lib/firebase/store";
import { can, type Actor } from "@/lib/permissions/definitions";
import { fromDbDate, toDbDate } from "@/lib/validations/common";
import { queryTasks, rowContext, toListRow } from "./fs-query";
import { applyTaskTransition, type TaskStatus } from "./rules";
import type { Api } from "./service.types";
import { commentSchema, progressUpdateSchema, taskInputSchema, taskListQuerySchema, type TaskData } from "./validation";

/**
 * Tasks on Firestore: `orgs/{org}/tasks/{id}` (departments + assignees embedded as id arrays),
 * comments in `tasks/{id}/comments`, history in the org-level `taskActivity` collection.
 * Every write is one transaction: task + history + notifications + project visibility counters
 * (`projects.taskAssigneeCounts`) + audit. Optimistic concurrency via `version`, as on PostgreSQL.
 */

type ActivityAction = "CREATED" | "EDITED" | "ASSIGNEES_CHANGED" | "DEPARTMENTS_CHANGED" | "OWNER_CHANGED" | "STATUS_CHANGED" | "PROGRESS_CHANGED" | "DUE_DATE_CHANGED" | "COMMENT_ADDED" | "COMPLETED" | "REOPENED";
type ActivityRow = { action: ActivityAction; fromValue?: unknown; toValue?: unknown };

const taskRef = (orgId: string, id: string) => ref(orgId, COL.tasks, id);
const conflict = () => new ConflictError("This task was changed by someone else. Reload to see the latest version, then try again.");

export const listTasks: Api["listTasks"] = async (actor, rawQuery) => {
  const query = taskListQuerySchema.parse(rawQuery ?? {});
  const { rows, ctx } = await queryTasks(actor, query, query.sort, query.dir);
  return { rows: paginate(rows, query.page, query.pageSize).map((t) => toListRow(t, ctx)), total: rows.length, page: query.page, pageSize: query.pageSize, query };
};

async function loadTask(orgId: string, id: string): Promise<TaskRec | null> {
  const snap = await taskRef(orgId, id).get();
  return snap.exists ? toTask({ ...snap.data()!, id: snap.id }) : null;
}

export const getTask: Api["getTask"] = async (actor, id) => {
  const [t, ctx] = await Promise.all([loadTask(actor.organizationId, id), rowContext(actor.organizationId)]);
  const project = t ? ctx.projects.get(t.projectId) : undefined;
  if (!t || !taskVisible(actor, t, project)) throw new NotFoundError("Task");
  const [comments, activity] = await Promise.all([
    taskRef(actor.organizationId, id).collection(SUB.taskComments).orderBy("createdAt", "asc").get(),
    col(actor.organizationId, COL.taskActivity).where("taskId", "==", id).orderBy("createdAt", "desc").limit(100).get(),
  ]);
  const person = (uid: string | null) => {
    const u = uid ? ctx.users.get(uid) : undefined;
    return u ? { id: u.id, fullName: u.fullName } : null;
  };
  const manageable = taskManageable(actor, t, project);
  const isAssignee = t.assigneeIds.includes(actor.id);
  return {
    task: {
      id: t.id,
      organizationId: t.organizationId,
      code: t.code,
      title: t.title,
      description: t.description,
      projectId: t.projectId,
      startDate: t.startDate,
      dueDate: t.dueDate,
      priority: t.priority,
      status: t.status,
      progress: t.progress,
      ownerId: t.ownerId,
      createdById: t.createdById,
      completedAt: t.completedAt,
      version: t.version,
      departmentSortKey: t.departmentSortKey,
      assigneeSortKey: t.assigneeSortKey,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      project: { id: t.projectId, code: project?.code ?? "", name: project?.name ?? "", archivedAt: project?.archivedAt ?? null },
      owner: person(t.ownerId),
      createdBy: person(t.createdById) ?? { id: t.createdById, fullName: "Unknown" },
      departments: t.departmentIds
        .map((d) => ctx.depts.get(d))
        .filter((d) => !!d)
        .map((d) => ({ taskId: t.id, departmentId: d.id, assignedAt: t.departmentAssignedAt[d.id] ?? t.createdAt, department: { id: d.id, name: d.name, status: d.status } }))
        .sort((a, b) => a.department.name.localeCompare(b.department.name)),
      assignees: t.assignees
        .map((a) => ({ a, u: ctx.users.get(a.userId) }))
        .filter((x) => !!x.u)
        .map(({ a, u }) => ({ taskId: t.id, userId: a.userId, assignedById: a.assignedById, assignedAt: a.assignedAt, user: { id: u!.id, fullName: u!.fullName, designation: u!.designation, whatsappNumber: u!.whatsappNumber, status: u!.status } }))
        .sort((a, b) => a.user.fullName.localeCompare(b.user.fullName)),
      comments: comments.docs.map((c) => ({ id: c.id, taskId: t.id, authorId: c.get("authorId") as string, body: c.get("body") as string, createdAt: toDateReq(c.get("createdAt")), author: person(c.get("authorId")) ?? { id: c.get("authorId"), fullName: "Unknown" } })),
      activity: activity.docs.map((a) => ({
        id: a.id,
        taskId: t.id,
        actorId: a.get("actorId") as string,
        action: a.get("action") as ActivityAction,
        fromValue: a.get("fromValue") ?? null,
        toValue: a.get("toValue") ?? null,
        createdAt: toDateReq(a.get("createdAt")),
        actor: person(a.get("actorId")) ?? { id: a.get("actorId"), fullName: "Unknown" },
      })),
    },
    capabilities: {
      canEdit: manageable,
      canUpdateProgress: manageable || (isAssignee && can(actor, "tasks.update_assigned")),
      canCancel: manageable,
      canComment: can(actor, "tasks.comment"),
      isAssignee,
    },
  } as Awaited<ReturnType<Api["getTask"]>>;
};

function parseTask(input: unknown): TaskData {
  const parsed = taskInputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  return parsed.data;
}

async function assertProjectForTasks(actor: Actor, projectId: string) {
  const project = (await projectsById(actor.organizationId)).get(projectId);
  if (!project || !projectManageable(actor, project)) throw new ValidationError("Select a project you have access to.", { projectId: "Project not found or not accessible." });
  if (project.archivedAt) throw new ValidationError("Tasks cannot be added to an archived project.", { projectId: "This project is archived." });
  if (project.status === "CANCELLED") throw new ValidationError("Tasks cannot be added to a cancelled project.", { projectId: "This project is cancelled." });
}

async function assertAssignable(orgId: string, data: { departmentIds: string[]; assigneeIds: string[] }, keep: { departmentIds: string[]; assigneeIds: string[] }) {
  const newDepartments = data.departmentIds.filter((d) => !keep.departmentIds.includes(d));
  const newUsers = data.assigneeIds.filter((u) => !keep.assigneeIds.includes(u));
  const [depts, users] = await Promise.all([departmentsById(orgId), usersById(orgId)]);
  if (newDepartments.some((d) => depts.get(d)?.status !== "ACTIVE")) throw new ValidationError("Selected departments must exist and be active.", { departmentIds: "One or more departments are inactive or do not exist." });
  if (newUsers.some((u) => users.get(u)?.status !== "ACTIVE")) throw new ValidationError("Selected team members must exist and be active.", { assigneeIds: "One or more team members are inactive or do not exist." });
}

/** Multi-value sort keys (filters.ts semantics): alphabetically-first department / assignee name, lower-cased. */
async function sortKeys(orgId: string, departmentIds: string[], assigneeIds: string[]) {
  const [depts, users] = await Promise.all([departmentsById(orgId), usersById(orgId)]);
  const first = (xs: string[]) => xs.filter(Boolean).sort()[0] ?? null;
  return { departmentSortKey: first(departmentIds.map((d) => lower(depts.get(d)?.name))), assigneeSortKey: first(assigneeIds.map((u) => lower(users.get(u)?.fullName))) };
}

async function names(orgId: string, kind: "user" | "department", ids: string[]) {
  if (!ids.length) return [] as string[];
  if (kind === "user") {
    const users = await usersById(orgId);
    return ids.map((i) => users.get(i)?.fullName).filter((n): n is string => !!n).sort();
  }
  const depts = await departmentsById(orgId);
  return ids.map((i) => depts.get(i)?.name).filter((n): n is string => !!n).sort();
}

const viewerIds = (assigneeIds: string[], ownerId: string | null, createdById: string) => [...new Set([...assigneeIds, ...(ownerId ? [ownerId] : []), createdById])];

function writeActivity(tx: Transaction, orgId: string, task: { id: string; projectId: string }, actorId: string, rows: ActivityRow[], at = nowTs()) {
  for (const a of rows) {
    tx.create(col(orgId, COL.taskActivity).doc(newId()), { taskId: task.id, projectId: task.projectId, actorId, action: a.action, fromValue: a.fromValue ?? null, toValue: a.toValue ?? null, createdAt: at });
  }
}

function notify(tx: Transaction, orgId: string, userIds: string[], actor: Actor, task: { id: string; code: string; title: string }, type: string, title: string) {
  for (const userId of userIds.filter((u) => u !== actor.id)) {
    tx.create(col(orgId, COL.notifications).doc(newId()), { userId, type, title, body: `${task.code} · ${task.title}`, link: `/tasks/${task.id}`, readAt: null, createdAt: nowTs() });
  }
}

/** Project visibility through tasks: `taskAssigneeCounts.{user}` += delta (write-only). */
function bumpAssignees(tx: Transaction, orgId: string, projectId: string, delta: Record<string, number>) {
  const data: Record<string, FieldValue> = {};
  for (const [uid, d] of Object.entries(delta)) if (d) data[`taskAssigneeCounts.${uid}`] = FieldValue.increment(d);
  if (Object.keys(data).length) {
    tx.update(ref(orgId, COL.projects, projectId), data);
    touch(tx, orgId, COL.projects);
  }
}

export const createTask: Api["createTask"] = async (actor, input) => {
  if (!can(actor, "tasks.create")) throw new ForbiddenError();
  const data = parseTask(input);
  const transition = applyTaskTransition({ status: "TODO", progress: 0, completedAt: null }, { status: data.status, progress: data.progress });
  if (!transition.ok) throw new ValidationError(transition.error, { [transition.field]: transition.error });
  await assertProjectForTasks(actor, data.projectId);
  await assertAssignable(actor.organizationId, data, { departmentIds: [], assigneeIds: [] });
  const keys = await sortKeys(actor.organizationId, data.departmentIds, data.assigneeIds);
  const id = newId();
  const now = nowTs();
  const s = transition.state;
  const code = await adminDb().runTransaction(async (tx) => {
    const code = await allocateCode(tx, actor.organizationId, "TASK");
    const doc = {
      organizationId: actor.organizationId,
      code,
      title: data.title,
      titleLower: lower(data.title),
      description: data.description,
      projectId: data.projectId,
      startDate: data.startDate,
      dueDate: data.dueDate,
      priority: data.priority,
      priorityRank: PRIORITY_RANK[data.priority],
      status: s.status,
      progress: s.progress,
      completedAt: s.completedAt,
      ownerId: data.ownerId,
      createdById: actor.id,
      version: 1,
      departmentIds: data.departmentIds,
      departmentAssignedAt: Object.fromEntries(data.departmentIds.map((d) => [d, now])),
      assigneeIds: data.assigneeIds,
      assignees: data.assigneeIds.map((userId) => ({ userId, assignedById: actor.id, assignedAt: now })),
      viewerIds: viewerIds(data.assigneeIds, data.ownerId, actor.id),
      ...keys,
      createdAt: now,
      updatedAt: now,
    };
    tx.create(taskRef(actor.organizationId, id), doc);
    touch(tx, actor.organizationId, COL.tasks); // invalidates the cached task list on every server instance
    bumpAssignees(tx, actor.organizationId, data.projectId, Object.fromEntries(data.assigneeIds.map((u) => [u, 1])));
    writeActivity(tx, actor.organizationId, { id, projectId: data.projectId }, actor.id, [
      { action: "CREATED", toValue: { status: s.status, progress: s.progress, priority: data.priority, assigneeIds: data.assigneeIds, departmentIds: data.departmentIds } },
    ], now);
    notify(tx, actor.organizationId, data.assigneeIds, actor, { id, code, title: data.title }, "task.assigned", "You were assigned a task");
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "task.created", entityType: "task", entityId: id, summary: `Created task ${code} – ${data.title}` });
    return code;
  });
  return { id, code, title: data.title, status: s.status, progress: s.progress, version: 1 } as Awaited<ReturnType<Api["createTask"]>>;
};

function transitionActivity(before: { status: string; progress: number }, after: { status: string; progress: number }, flags: { completed: boolean; reopened: boolean }): ActivityRow[] {
  const rows: ActivityRow[] = [];
  if (flags.completed) rows.push({ action: "COMPLETED", fromValue: before.status, toValue: after.status });
  else if (flags.reopened) rows.push({ action: "REOPENED", fromValue: before.status, toValue: after.status });
  else if (before.status !== after.status) rows.push({ action: "STATUS_CHANGED", fromValue: before.status, toValue: after.status });
  if (before.progress !== after.progress) rows.push({ action: "PROGRESS_CHANGED", fromValue: before.progress, toValue: after.progress });
  return rows;
}

export const updateTask: Api["updateTask"] = async (actor, id, input) => {
  if (!can(actor, "tasks.manage")) throw new ForbiddenError();
  const data = parseTask(input.data);
  const before = await loadTask(actor.organizationId, id);
  const projects = await projectsById(actor.organizationId);
  if (!before || !taskManageable(actor, before, projects.get(before.projectId))) {
    if (before && taskVisible(actor, before, projects.get(before.projectId))) throw new ForbiddenError();
    throw new NotFoundError("Task");
  }
  if (before.projectId !== data.projectId) await assertProjectForTasks(actor, data.projectId);
  await assertAssignable(actor.organizationId, data, { departmentIds: before.departmentIds, assigneeIds: before.assigneeIds });
  const transition = applyTaskTransition(
    { status: before.status as TaskStatus, progress: before.progress, completedAt: before.completedAt },
    { status: data.status !== before.status ? data.status : undefined, progress: data.progress !== before.progress ? data.progress : undefined },
  );
  if (!transition.ok) throw new ValidationError(transition.error, { [transition.field]: transition.error });
  const s = transition.state;

  const addDeps = data.departmentIds.filter((d) => !before.departmentIds.includes(d));
  const delDeps = before.departmentIds.filter((d) => !data.departmentIds.includes(d));
  const addUsers = data.assigneeIds.filter((u) => !before.assigneeIds.includes(u));
  const delUsers = before.assigneeIds.filter((u) => !data.assigneeIds.includes(u));

  const activity: ActivityRow[] = [];
  const edited: Record<string, { from: unknown; to: unknown }> = {};
  if (before.title !== data.title) edited.title = { from: before.title, to: data.title };
  if ((before.description ?? null) !== data.description) edited.description = { from: before.description ? "(previous text)" : null, to: data.description ? "(updated text)" : null };
  if (before.priority !== data.priority) edited.priority = { from: before.priority, to: data.priority };
  if (fromDbDate(before.startDate) !== (data.startDate ?? "")) edited.startDate = { from: fromDbDate(before.startDate) || null, to: data.startDate };
  if (before.projectId !== data.projectId) edited.projectId = { from: before.projectId, to: data.projectId };
  if (Object.keys(edited).length) activity.push({ action: "EDITED", fromValue: Object.fromEntries(Object.entries(edited).map(([k, v]) => [k, v.from])), toValue: Object.fromEntries(Object.entries(edited).map(([k, v]) => [k, v.to])) });
  if (fromDbDate(before.dueDate) !== (data.dueDate ?? "")) activity.push({ action: "DUE_DATE_CHANGED", fromValue: fromDbDate(before.dueDate) || null, toValue: data.dueDate ?? null });
  if (addUsers.length || delUsers.length) activity.push({ action: "ASSIGNEES_CHANGED", fromValue: await names(actor.organizationId, "user", before.assigneeIds), toValue: await names(actor.organizationId, "user", data.assigneeIds) });
  if (addDeps.length || delDeps.length) activity.push({ action: "DEPARTMENTS_CHANGED", fromValue: await names(actor.organizationId, "department", before.departmentIds), toValue: await names(actor.organizationId, "department", data.departmentIds) });
  if (before.ownerId !== data.ownerId) activity.push({ action: "OWNER_CHANGED", fromValue: (await names(actor.organizationId, "user", before.ownerId ? [before.ownerId] : []))[0] ?? null, toValue: (await names(actor.organizationId, "user", data.ownerId ? [data.ownerId] : []))[0] ?? null });
  activity.push(...transitionActivity(before, s, transition));
  const keys = await sortKeys(actor.organizationId, data.departmentIds, data.assigneeIds);
  const now = nowTs();

  await adminDb().runTransaction(async (tx) => {
    const r = taskRef(actor.organizationId, id);
    const snap = await tx.get(r);
    if (!snap.exists || snap.get("version") !== input.version) throw conflict();
    const prevAssignees = (snap.get("assignees") ?? []) as { userId: string }[];
    const prevDeptAt = (snap.get("departmentAssignedAt") ?? {}) as Record<string, unknown>;
    tx.update(r, {
      title: data.title,
      titleLower: lower(data.title),
      description: data.description,
      projectId: data.projectId,
      startDate: data.startDate,
      dueDate: data.dueDate,
      priority: data.priority,
      priorityRank: PRIORITY_RANK[data.priority],
      status: s.status,
      progress: s.progress,
      completedAt: s.completedAt,
      ownerId: data.ownerId,
      departmentIds: data.departmentIds,
      departmentAssignedAt: Object.fromEntries(data.departmentIds.map((d) => [d, prevDeptAt[d] ?? now])),
      assigneeIds: data.assigneeIds,
      assignees: [...prevAssignees.filter((a) => data.assigneeIds.includes(a.userId)), ...addUsers.map((userId) => ({ userId, assignedById: actor.id, assignedAt: now }))],
      viewerIds: viewerIds(data.assigneeIds, data.ownerId, before.createdById),
      ...keys,
      version: FieldValue.increment(1),
      updatedAt: now,
    });
    touch(tx, actor.organizationId, COL.tasks);
    if (before.projectId !== data.projectId) {
      bumpAssignees(tx, actor.organizationId, before.projectId, Object.fromEntries(before.assigneeIds.map((u) => [u, -1])));
      bumpAssignees(tx, actor.organizationId, data.projectId, Object.fromEntries(data.assigneeIds.map((u) => [u, 1])));
    } else {
      bumpAssignees(tx, actor.organizationId, data.projectId, { ...Object.fromEntries(addUsers.map((u) => [u, 1])), ...Object.fromEntries(delUsers.map((u) => [u, -1])) });
    }
    writeActivity(tx, actor.organizationId, { id, projectId: data.projectId }, actor.id, activity, now);
    notify(tx, actor.organizationId, addUsers, actor, { id, code: before.code, title: data.title }, "task.assigned", "You were assigned a task");
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "task.updated", entityType: "task", entityId: id, summary: `Updated task ${before.code}`, metadata: { changes: activity.map((a) => a.action) } });
  });
  return { id, code: before.code, title: data.title, status: s.status, progress: s.progress, version: before.version + 1, startDate: toDbDate(data.startDate), dueDate: toDbDate(data.dueDate) } as Awaited<ReturnType<Api["updateTask"]>>;
};

export const updateTaskProgress: Api["updateTaskProgress"] = async (actor, input) => {
  const parsed = progressUpdateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  const { taskId, version, status, progress } = parsed.data;
  const projects = await projectsById(actor.organizationId);
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(taskRef(actor.organizationId, taskId));
    const task = snap.exists ? toTask({ ...snap.data()!, id: snap.id }) : null;
    const project = task ? projects.get(task.projectId) : undefined;
    if (!task || !taskVisible(actor, task, project)) throw new NotFoundError("Task");
    const manageable = taskManageable(actor, task, project);
    const isAssignee = task.assigneeIds.includes(actor.id);
    if (!manageable && !(isAssignee && can(actor, "tasks.update_assigned"))) throw new ForbiddenError("Only the task's assignees or managers can update it.");
    if (!manageable && (status === "CANCELLED" || task.status === "CANCELLED")) throw new ForbiddenError("Only a manager can cancel or restore a cancelled task.");
    const transition = applyTaskTransition(
      { status: task.status as TaskStatus, progress: task.progress, completedAt: task.completedAt },
      { status: status !== task.status ? status : undefined, progress: progress !== task.progress ? progress : undefined },
    );
    if (!transition.ok) throw new ValidationError(transition.error, { [transition.field]: transition.error });
    const after = transition.state;
    const row = (v: number, st: string, pr: number) => ({ id: task.id, code: task.code, title: task.title, status: st, progress: pr, version: v }) as Awaited<ReturnType<Api["updateTaskProgress"]>>;
    if (after.status === task.status && after.progress === task.progress) return row(task.version, task.status, task.progress);
    if (task.version !== version) throw conflict();
    const now = nowTs();
    tx.update(snap.ref, { status: after.status, progress: after.progress, completedAt: after.completedAt, version: task.version + 1, updatedAt: now });
    touch(tx, actor.organizationId, COL.tasks);
    writeActivity(tx, actor.organizationId, task, actor.id, transitionActivity(task, after, transition), now);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "task.progress_updated", entityType: "task", entityId: taskId, summary: `${task.code}: ${task.status}/${task.progress}% → ${after.status}/${after.progress}%` });
    return row(task.version + 1, after.status, after.progress);
  });
};

export const addComment: Api["addComment"] = async (actor, input) => {
  if (!can(actor, "tasks.comment")) throw new ForbiddenError();
  const parsed = commentSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  const task = await loadTask(actor.organizationId, parsed.data.taskId);
  const projects = await projectsById(actor.organizationId);
  if (!task || !taskVisible(actor, task, projects.get(task.projectId))) throw new NotFoundError("Task");
  const id = newId();
  const now = nowTs();
  await adminDb().runTransaction(async (tx) => {
    tx.create(taskRef(actor.organizationId, task.id).collection(SUB.taskComments).doc(id), { authorId: actor.id, body: parsed.data.body, createdAt: now });
    writeActivity(tx, actor.organizationId, task, actor.id, [{ action: "COMMENT_ADDED", toValue: { commentId: id } }], now);
    notify(tx, actor.organizationId, [...new Set([...task.assigneeIds, task.createdById])], actor, task, "task.comment", "New comment on a task");
  });
  return { id, taskId: task.id, authorId: actor.id, body: parsed.data.body, createdAt: now.toDate() };
};
