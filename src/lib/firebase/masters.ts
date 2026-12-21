import "server-only";
import { cache } from "react";
import type { DocumentData } from "firebase-admin/firestore";
import { ADMIN_ROLE_KEYS, can, type Actor, type RoleKey } from "@/lib/permissions/definitions";
import { COL } from "./paths";
import { col, listAll, loadAll, str, strArr, toDate, toDateReq } from "./store";

/**
 * Typed views of the org reference collections + the project / task / member access rules
 * (see docs/firebase-migration/DATA-MAPPING.md), evaluated on documents.
 */

type D = DocumentData & { id: string };
const tsMap = (v: unknown): Record<string, Date> => {
  const out: Record<string, Date> = {};
  if (v && typeof v === "object") for (const [k, t] of Object.entries(v as Record<string, unknown>)) out[k] = toDateReq(t);
  return out;
};

// ─────────────────────────────── Users ───────────────────────────────

export type UserRec = {
  id: string;
  organizationId: string;
  employeeCode: string;
  username: string;
  email: string;
  fullName: string;
  phone: string | null;
  whatsappNumber: string | null;
  designation: string | null;
  joiningDate: Date | null;
  roleKey: RoleKey;
  status: "ACTIVE" | "INACTIVE";
  primaryDepartmentId: string | null;
  departmentIds: string[];
  departmentJoinedAt: Record<string, Date>;
  mustChangePassword: boolean;
  passwordChangedAt: Date | null;
  lastLoginAt: Date | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export const toUser = (d: D): UserRec => ({
  id: d.id,
  organizationId: d.organizationId,
  employeeCode: d.employeeCode,
  username: d.username,
  email: d.email,
  fullName: d.fullName,
  phone: str(d.phone),
  whatsappNumber: str(d.whatsappNumber),
  designation: str(d.designation),
  joiningDate: toDate(d.joiningDate),
  roleKey: d.roleKey,
  status: d.status === "INACTIVE" ? "INACTIVE" : "ACTIVE",
  primaryDepartmentId: str(d.primaryDepartmentId),
  departmentIds: strArr(d.departmentIds),
  departmentJoinedAt: tsMap(d.departmentJoinedAt),
  mustChangePassword: d.mustChangePassword === true,
  passwordChangedAt: toDate(d.passwordChangedAt),
  lastLoginAt: toDate(d.lastLoginAt),
  createdById: str(d.createdById),
  createdAt: toDateReq(d.createdAt),
  updatedAt: toDateReq(d.updatedAt),
});

export async function usersById(orgId: string): Promise<Map<string, UserRec>> {
  const all = await loadAll(orgId, COL.users);
  return new Map([...all.values()].map((d) => [d.id, toUser(d)]));
}

export const memberVisible = (actor: Actor, u: Pick<UserRec, "id">) => can(actor, "members.view") || u.id === actor.id;
export function memberManageable(actor: Actor, u: Pick<UserRec, "roleKey">): boolean {
  if (actor.role === "SUPER_ADMIN") return true;
  if (!can(actor, "members.manage")) return false;
  return !ADMIN_ROLE_KEYS.includes(u.roleKey);
}

// ─────────────────────────── Departments ───────────────────────────

export type DeptRec = { id: string; organizationId: string; code: string; name: string; description: string | null; headId: string | null; status: "ACTIVE" | "INACTIVE"; createdAt: Date; updatedAt: Date };
export const toDept = (d: D): DeptRec => ({
  id: d.id,
  organizationId: d.organizationId,
  code: d.code,
  name: d.name,
  description: str(d.description),
  headId: str(d.headId),
  status: d.status === "INACTIVE" ? "INACTIVE" : "ACTIVE",
  createdAt: toDateReq(d.createdAt),
  updatedAt: toDateReq(d.updatedAt),
});
export async function departmentsById(orgId: string): Promise<Map<string, DeptRec>> {
  const all = await loadAll(orgId, COL.departments);
  return new Map([...all.values()].map((d) => [d.id, toDept(d)]));
}

// ─────────────────────────────── Projects ───────────────────────────────

export type ProjectRec = {
  id: string;
  organizationId: string;
  code: string;
  name: string;
  siteAddress: string;
  description: string;
  startDate: Date | null;
  expectedCompletionDate: Date | null;
  priority: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  status: "PLANNING" | "ACTIVE" | "ON_HOLD" | "COMPLETED" | "CANCELLED";
  managerId: string | null;
  clientId: string | null;
  createdById: string;
  archivedAt: Date | null;
  archivedById: string | null;
  memberIds: string[];
  memberAddedAt: Record<string, Date>;
  /** userId → number of this project's tasks assigned to them (project visibility via tasks). */
  taskAssigneeCounts: Record<string, number>;
  createdAt: Date;
  updatedAt: Date;
};
export const toProject = (d: D): ProjectRec => ({
  id: d.id,
  organizationId: d.organizationId,
  code: d.code,
  name: d.name,
  siteAddress: d.siteAddress ?? "",
  description: d.description ?? "",
  startDate: toDate(d.startDate),
  expectedCompletionDate: toDate(d.expectedCompletionDate),
  priority: d.priority,
  status: d.status,
  managerId: str(d.managerId),
  clientId: str(d.clientId),
  createdById: d.createdById,
  archivedAt: toDate(d.archivedAt),
  archivedById: str(d.archivedById),
  memberIds: strArr(d.memberIds),
  memberAddedAt: tsMap(d.memberAddedAt),
  taskAssigneeCounts: (d.taskAssigneeCounts ?? {}) as Record<string, number>,
  createdAt: toDateReq(d.createdAt),
  updatedAt: toDateReq(d.updatedAt),
});
export async function projectsById(orgId: string): Promise<Map<string, ProjectRec>> {
  const all = await loadAll(orgId, COL.projects);
  return new Map([...all.values()].map((d) => [d.id, toProject(d)]));
}

/** scopes.projectMembershipWhere */
export const projectJoined = (actor: Actor, p: ProjectRec) => p.managerId === actor.id || p.createdById === actor.id || p.memberIds.includes(actor.id);
/** scopes.projectAccessWhere */
export const projectVisible = (actor: Actor, p: ProjectRec) => can(actor, "projects.view_all") || projectJoined(actor, p) || (p.taskAssigneeCounts[actor.id] ?? 0) > 0;
/** scopes.projectManageWhere */
export const projectManageable = (actor: Actor, p: ProjectRec) => can(actor, "projects.view_all") || projectJoined(actor, p);

// ─────────────────────────────── Tasks ───────────────────────────────

export const PRIORITY_RANK = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 } as const;

export type TaskRec = {
  id: string;
  organizationId: string;
  code: string;
  title: string;
  description: string | null;
  projectId: string;
  startDate: Date | null;
  dueDate: Date | null;
  priority: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  status: "TODO" | "IN_PROGRESS" | "BLOCKED" | "COMPLETED" | "CANCELLED";
  progress: number;
  ownerId: string | null;
  createdById: string;
  completedAt: Date | null;
  version: number;
  departmentIds: string[];
  departmentAssignedAt: Record<string, Date>;
  assignees: { userId: string; assignedById: string | null; assignedAt: Date }[];
  assigneeIds: string[];
  departmentSortKey: string | null;
  assigneeSortKey: string | null;
  createdAt: Date;
  updatedAt: Date;
};
export const toTask = (d: D): TaskRec => ({
  id: d.id,
  organizationId: d.organizationId,
  code: d.code,
  title: d.title,
  description: str(d.description),
  projectId: d.projectId,
  startDate: toDate(d.startDate),
  dueDate: toDate(d.dueDate),
  priority: d.priority,
  status: d.status,
  progress: Number(d.progress ?? 0),
  ownerId: str(d.ownerId),
  createdById: d.createdById,
  completedAt: toDate(d.completedAt),
  version: Number(d.version ?? 1),
  departmentIds: strArr(d.departmentIds),
  departmentAssignedAt: tsMap(d.departmentAssignedAt),
  assignees: (Array.isArray(d.assignees) ? d.assignees : []).map((a: DocumentData) => ({ userId: a.userId, assignedById: str(a.assignedById), assignedAt: toDateReq(a.assignedAt) })),
  assigneeIds: strArr(d.assigneeIds),
  departmentSortKey: str(d.departmentSortKey),
  assigneeSortKey: str(d.assigneeSortKey),
  createdAt: toDateReq(d.createdAt),
  updatedAt: toDateReq(d.updatedAt),
});

const ownTask = (actor: Actor, t: TaskRec) => t.assigneeIds.includes(actor.id) || t.ownerId === actor.id;
/** scopes.taskAccessWhere */
export function taskVisible(actor: Actor, t: TaskRec, project: ProjectRec | undefined): boolean {
  if (can(actor, "tasks.view_all")) return true;
  if (can(actor, "tasks.manage") || can(actor, "tasks.create")) return ownTask(actor, t) || t.createdById === actor.id || (!!project && projectManageable(actor, project));
  return ownTask(actor, t);
}
/** scopes.taskManageWhere */
export function taskManageable(actor: Actor, t: TaskRec, project: ProjectRec | undefined): boolean {
  if (!can(actor, "tasks.manage")) return false;
  if (can(actor, "tasks.view_all")) return true;
  return t.createdById === actor.id || (!!project && projectManageable(actor, project));
}

/** Fields read for task lists / counts (field mask: the long description stays on the server). */
const TASK_LIST_FIELDS = ["organizationId", "code", "title", "projectId", "startDate", "dueDate", "priority", "status", "progress", "ownerId", "createdById", "completedAt", "version", "departmentIds", "assigneeIds", "assignees", "departmentSortKey", "assigneeSortKey", "createdAt", "updatedAt"];

export type TaskNarrowing = { projectId?: string; assigneeId?: string; departmentId?: string; withDescription?: boolean };

/**
 * Tasks the actor may see, read with indexed queries only:
 *  - a narrowing filter (project / assignee / department) → one equality or array-contains query;
 *  - otherwise, `tasks.view_all` → the org's tasks; everyone else → `viewerIds ∋ me` (assigned,
 *    owner or creator) ∪ `projectId in [projects I manage]` (chunks of 30).
 * The exact access rule (taskVisible) is then applied to every document.
 */
export const visibleTasks = cache(async (actor: Actor, narrowing: TaskNarrowing = {}): Promise<TaskRec[]> => {
  const tasks = col(actor.organizationId, COL.tasks);
  const fields = narrowing.withDescription ? [...TASK_LIST_FIELDS, "description"] : TASK_LIST_FIELDS;
  const projects = await projectsById(actor.organizationId);
  if (!narrowing.withDescription) {
    // Batch 5: the org's task list (without descriptions) is cached per server instance and invalidated EXACTLY — every task
    // write bumps `meta/versions.tasks` in its own transaction — so a screen costs ONE read (the versions document, shared by
    // the whole request) instead of one read per task. The actor's exact access rule is applied in memory, as before.
    const all = (await listAll(actor.organizationId, COL.tasks, TASK_LIST_FIELDS)).map(toTask);
    return all.filter((t) => (!narrowing.projectId || t.projectId === narrowing.projectId) && (!narrowing.assigneeId || t.assigneeIds.includes(narrowing.assigneeId)) && (!narrowing.departmentId || t.departmentIds.includes(narrowing.departmentId)) && taskVisible(actor, t, projects.get(t.projectId)));
  }
  const queries: FirebaseFirestore.Query[] = [];
  if (narrowing.projectId) queries.push(tasks.where("projectId", "==", narrowing.projectId));
  else if (narrowing.assigneeId) queries.push(tasks.where("assigneeIds", "array-contains", narrowing.assigneeId));
  else if (narrowing.departmentId) queries.push(tasks.where("departmentIds", "array-contains", narrowing.departmentId));
  else if (can(actor, "tasks.view_all")) queries.push(tasks);
  else {
    queries.push(tasks.where("viewerIds", "array-contains", actor.id));
    if (can(actor, "tasks.manage") || can(actor, "tasks.create")) {
      const managed = [...projects.values()].filter((p) => projectManageable(actor, p)).map((p) => p.id);
      for (let i = 0; i < managed.length; i += 30) queries.push(tasks.where("projectId", "in", managed.slice(i, i + 30)));
    }
  }
  const snaps = await Promise.all(queries.map((q) => q.select(...fields).get()));
  const seen = new Map<string, TaskRec>();
  for (const s of snaps) for (const d of s.docs) if (!seen.has(d.id)) seen.set(d.id, toTask({ ...d.data(), id: d.id }));
  return [...seen.values()].filter((t) => taskVisible(actor, t, projects.get(t.projectId)));
});
