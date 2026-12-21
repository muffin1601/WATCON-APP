import "server-only";
import { ForbiddenError, NotFoundError, ValidationError, zodFieldErrors } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { projectManageable, projectVisible, projectsById, usersById, visibleTasks, type ProjectRec } from "@/lib/firebase/masters";
import { COL, SUB } from "@/lib/firebase/paths";
import { allocateCode, auditTx, by, col, dayStr, has, lower, newId, nowTs, paginate, ref, toDateReq, touch, type SortDir } from "@/lib/firebase/store";
import { ROLE_LABELS, can, type Actor } from "@/lib/permissions/definitions";
import { DRIVING_SO, dec } from "@/modules/commercial/core.fs";
import { completionRate } from "@/modules/tasks/rules";
import type { Api, DeliveryProgress, TaskCounts } from "./service.types";
import { projectInputSchema, projectListQuerySchema, statusUpdateSchema, type ProjectData, type ProjectListQuery } from "./validation";

/**
 * Projects on Firestore. Access = manager / creator / member, or a task assigned in the project
 * (`taskAssigneeCounts`, maintained by the task service in the same transaction as the task).
 * Progress: sales-order delivery (value-weighted MATERIAL lines of confirmed orders) when the
 * project has one; otherwise task completion (`progressBasis` says which).
 */

const EMPTY_COUNTS: TaskCounts = { total: 0, completed: 0, cancelled: 0, open: 0, progress: 0, taskProgress: 0, progressBasis: "tasks", delivery: null };
/** Delivered share of confirmed sales orders' MATERIAL line value, per project. */
async function deliveryProgressByProject(orgId: string, projectIds: string[]): Promise<Map<string, DeliveryProgress>> {
  const map = new Map<string, DeliveryProgress>();
  if (!projectIds.length) return map;
  const wanted = new Set(projectIds);
  const snap = await col(orgId, COL.salesOrders).where("status", "in", [...DRIVING_SO]).get();
  const acc = new Map<string, { order: number; delivered: number }>();
  for (const d of snap.docs) {
    const so = d.data();
    if (!wanted.has(so.projectId)) continue;
    const a = acc.get(so.projectId) ?? { order: 0, delivered: 0 };
    for (const l of (so.lines ?? []) as { kind?: string; itemBrandId?: string | null; quantity?: number; deliveredQty?: number; returnedQty?: number; taxable?: number }[]) {
      if (l.kind !== "MATERIAL" || !l.itemBrandId) continue;
      const taxable = l.taxable ?? 0;
      const qty = l.quantity ?? 0;
      a.order += taxable;
      if (qty > 0) a.delivered += (taxable * Math.min(Math.max((l.deliveredQty ?? 0) - (l.returnedQty ?? 0), 0), qty)) / qty;
    }
    acc.set(so.projectId, a);
  }
  for (const [id, a] of acc) {
    if (a.order <= 0) continue;
    const pct = Math.round((a.delivered / a.order) * 100);
    map.set(id, { progress: Math.min(100, Math.max(0, pct)), orderValue: dec.money(a.order), deliveredValue: dec.money(Math.round(a.delivered)) });
  }
  return map;
}

const person = (u: { id: string; fullName: string } | undefined | null) => (u ? { id: u.id, fullName: u.fullName } : null);

export const taskCountsByProject: Api["taskCountsByProject"] = async (actor, projectIds) => {
  const map = new Map<string, TaskCounts>();
  if (!projectIds.length) return map;
  const wanted = new Set(projectIds);
  const tasks = projectIds.length === 1 ? await visibleTasks(actor, { projectId: projectIds[0] }) : await visibleTasks(actor);
  for (const t of tasks) {
    if (!wanted.has(t.projectId)) continue;
    const c = map.get(t.projectId) ?? { ...EMPTY_COUNTS };
    c.total += 1;
    if (t.status === "COMPLETED") c.completed += 1;
    else if (t.status === "CANCELLED") c.cancelled += 1;
    else c.open += 1;
    map.set(t.projectId, c);
  }
  const delivery = await deliveryProgressByProject(actor.organizationId, projectIds);
  for (const id of projectIds) {
    const c = map.get(id) ?? { ...EMPTY_COUNTS };
    c.taskProgress = completionRate(c);
    const d = delivery.get(id) ?? null;
    c.delivery = d;
    c.progressBasis = d ? "delivery" : "tasks";
    c.progress = d ? d.progress : c.taskProgress;
    map.set(id, c);
  }
  return map;
};

export const listProjects: Api["listProjects"] = async (actor, rawQuery) => {
  const query: ProjectListQuery = projectListQuerySchema.parse(rawQuery ?? {});
  const [projects, users] = await Promise.all([projectsById(actor.organizationId), usersById(actor.organizationId)]);
  let rows = [...projects.values()].filter((p) => projectVisible(actor, p));
  if (query.archived === "only") rows = rows.filter((p) => p.archivedAt);
  else if (query.archived !== "include") rows = rows.filter((p) => !p.archivedAt);
  if (query.status) rows = rows.filter((p) => p.status === query.status);
  if (query.q) rows = rows.filter((p) => has(p.name, query.q!) || has(p.code, query.q!) || has(p.siteAddress, query.q!));
  if (query.from) {
    const from = new Date(`${query.from}T00:00:00.000Z`);
    rows = rows.filter((p) => p.updatedAt >= from);
  }
  if (query.to) {
    const to = new Date(new Date(`${query.to}T00:00:00.000Z`).getTime() + 86_400_000);
    rows = rows.filter((p) => p.updatedAt < to);
  }
  rows.sort(by<ProjectRec>((p) => (query.sort === "name" ? lower(p.name) : p[query.sort]), query.dir as SortDir, (p) => p.id));
  const page = paginate(rows, query.page, query.pageSize);
  const counts = await taskCountsByProject(actor, page.map((r) => r.id));
  return {
    rows: page.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      siteAddress: p.siteAddress,
      status: p.status,
      priority: p.priority,
      updatedAt: p.updatedAt,
      archivedAt: p.archivedAt,
      manager: person(p.managerId ? users.get(p.managerId) : null),
      counts: counts.get(p.id) ?? EMPTY_COUNTS,
    })),
    total: rows.length,
    page: query.page,
    pageSize: query.pageSize,
    query,
  };
};

function capabilities(actor: Actor, p: ProjectRec) {
  const manageable = projectManageable(actor, p);
  const archived = p.archivedAt !== null;
  return {
    canEdit: manageable && can(actor, "projects.edit"),
    canArchive: manageable && can(actor, "projects.archive"),
    canPostStatus: manageable && !archived && can(actor, "projects.post_status"),
    canCreateTask: manageable && !archived && can(actor, "tasks.create"),
    canReport: can(actor, "reports.view") || can(actor, "reports.own"),
  };
}

/** Prisma `Project` row shape (pages and other modules receive the same fields). */
function projectRow(p: ProjectRec) {
  return {
    id: p.id,
    organizationId: p.organizationId,
    code: p.code,
    name: p.name,
    siteAddress: p.siteAddress,
    description: p.description,
    startDate: p.startDate,
    expectedCompletionDate: p.expectedCompletionDate,
    priority: p.priority,
    status: p.status,
    managerId: p.managerId,
    clientId: p.clientId,
    createdById: p.createdById,
    archivedAt: p.archivedAt,
    archivedById: p.archivedById,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

async function latestStatusUpdates(orgId: string, projectId: string, limit: number, offset = 0) {
  const snap = await ref(orgId, COL.projects, projectId).collection(SUB.projectStatusUpdates).orderBy("createdAt", "desc").offset(offset).limit(limit).get();
  return snap.docs.map((d) => ({ id: d.id, projectId, body: d.get("body") as string, authorId: d.get("authorId") as string, createdAt: toDateReq(d.get("createdAt")) }));
}

export const getProject: Api["getProject"] = async (actor, id) => {
  const [projects, users] = await Promise.all([projectsById(actor.organizationId), usersById(actor.organizationId)]);
  const p = projects.get(id);
  if (!p || !projectVisible(actor, p)) throw new NotFoundError("Project");
  const [counts, updates, clientSnap] = await Promise.all([taskCountsByProject(actor, [p.id]), latestStatusUpdates(actor.organizationId, p.id, 1), p.clientId ? ref(actor.organizationId, COL.parties, p.clientId).get() : null]);
  const manager = p.managerId ? users.get(p.managerId) : undefined;
  return {
    project: {
      ...projectRow(p),
      manager: manager ? { id: manager.id, fullName: manager.fullName, designation: manager.designation } : null,
      client: clientSnap?.exists ? { id: clientSnap.id, name: clientSnap.get("name") as string } : null,
      createdBy: person(users.get(p.createdById)) ?? { id: p.createdById, fullName: "Unknown" },
      archivedBy: person(p.archivedById ? users.get(p.archivedById) : null),
      members: p.memberIds
        .map((uid) => ({ uid, user: users.get(uid), addedAt: p.memberAddedAt[uid] ?? p.createdAt }))
        .filter((m) => m.user)
        .sort((a, b) => a.addedAt.getTime() - b.addedAt.getTime())
        .map((m) => ({ projectId: p.id, userId: m.uid, addedAt: m.addedAt, user: { id: m.user!.id, fullName: m.user!.fullName, designation: m.user!.designation, employeeCode: m.user!.employeeCode } })),
      statusUpdates: updates.map((u) => ({ ...u, author: person(users.get(u.authorId)) ?? { id: u.authorId, fullName: "Unknown" } })),
    },
    counts: counts.get(p.id) ?? EMPTY_COUNTS,
    capabilities: capabilities(actor, p),
  };
};

export const listProjectOptions: Api["listProjectOptions"] = async (actor, opts = {}) => {
  const projects = await projectsById(actor.organizationId);
  return [...projects.values()]
    .filter((p) => (opts.forTaskCreation ? projectManageable(actor, p) && !p.archivedAt && p.status !== "CANCELLED" : projectVisible(actor, p)))
    .sort(by((p) => p.name, "asc"))
    .slice(0, 1000)
    .map((p) => ({ id: p.id, code: p.code, name: p.name, clientId: p.clientId }));
};

function parseProject(input: unknown): ProjectData {
  const parsed = projectInputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  return parsed.data;
}

async function assertActiveUsers(orgId: string, ids: string[], field: string) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const users = await usersById(orgId);
  if (unique.some((u) => users.get(u)?.status !== "ACTIVE")) throw new ValidationError("Selected people must be active team members.", { [field]: "One or more selected people are inactive or do not exist." });
}

/** The chosen client must be an existing client party. */
async function assertClient(orgId: string, clientId: string | null) {
  if (!clientId) return;
  const snap = await ref(orgId, COL.parties, clientId).get();
  if (!snap.exists || !snap.get("isClient")) throw new ValidationError("Choose an existing client.", { clientId: "Not a client." });
}

function projectFields(data: ProjectData) {
  return {
    name: data.name,
    nameLower: lower(data.name),
    siteAddress: data.siteAddress,
    description: data.description,
    startDate: data.startDate,
    expectedCompletionDate: data.expectedCompletionDate,
    priority: data.priority,
    status: data.status,
    managerId: data.managerId,
    clientId: data.clientId,
  };
}

export const createProject: Api["createProject"] = async (actor, input) => {
  if (!can(actor, "projects.create")) throw new ForbiddenError();
  const data = parseProject(input);
  await assertActiveUsers(actor.organizationId, [...(data.managerId ? [data.managerId] : []), ...data.memberIds], "memberIds");
  await assertClient(actor.organizationId, data.clientId);
  const id = newId();
  const now = nowTs();
  const memberIds = [...new Set(data.memberIds)];
  const code = await adminDb().runTransaction(async (tx) => {
    const code = await allocateCode(tx, actor.organizationId, "PROJECT");
    tx.create(ref(actor.organizationId, COL.projects, id), {
      ...projectFields(data),
      organizationId: actor.organizationId,
      code,
      createdById: actor.id,
      archivedAt: null,
      archivedById: null,
      memberIds,
      memberAddedAt: Object.fromEntries(memberIds.map((m) => [m, now])),
      taskAssigneeCounts: {},
      createdAt: now,
      updatedAt: now,
    });
    touch(tx, actor.organizationId, COL.projects);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "project.created", entityType: "project", entityId: id, summary: `Created project ${code} – ${data.name}` });
    return code;
  });
  return { id, code, name: data.name, organizationId: actor.organizationId } as Awaited<ReturnType<Api["createProject"]>>;
};

async function findManageable(actor: Actor, id: string): Promise<ProjectRec> {
  const p = (await projectsById(actor.organizationId)).get(id);
  if (!p) throw new NotFoundError("Project");
  if (!projectManageable(actor, p)) {
    if (projectVisible(actor, p)) throw new ForbiddenError();
    throw new NotFoundError("Project");
  }
  return p;
}

export const updateProject: Api["updateProject"] = async (actor, id, input) => {
  if (!can(actor, "projects.edit")) throw new ForbiddenError();
  const data = parseProject(input);
  const before = await findManageable(actor, id);
  if (data.clientId !== before.clientId) await assertClient(actor.organizationId, data.clientId);
  await assertActiveUsers(actor.organizationId, [...(data.managerId && data.managerId !== before.managerId ? [data.managerId] : []), ...data.memberIds.filter((m) => !before.memberIds.includes(m))], "memberIds");
  const next = [...new Set(data.memberIds)];
  const toAdd = next.filter((m) => !before.memberIds.includes(m));
  const toRemove = before.memberIds.filter((m) => !next.includes(m));
  const now = nowTs();
  const fields = projectFields(data);
  const prev = { ...before, startDate: dayStr(before.startDate), expectedCompletionDate: dayStr(before.expectedCompletionDate) };
  const changed = (["name", "siteAddress", "description", "startDate", "expectedCompletionDate", "priority", "status", "managerId", "clientId"] as const).filter((k) => String(prev[k] ?? "") !== String(fields[k] ?? ""));
  await adminDb().runTransaction(async (tx) => {
    const r = ref(actor.organizationId, COL.projects, id);
    const snap = await tx.get(r);
    const added = { ...((snap.get("memberAddedAt") ?? {}) as Record<string, unknown>) };
    for (const m of toRemove) delete added[m];
    for (const m of toAdd) added[m] = now;
    tx.update(r, { ...fields, memberIds: next, memberAddedAt: added, updatedAt: now });
    touch(tx, actor.organizationId, COL.projects);
    auditTx(tx, {
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: "project.updated",
      entityType: "project",
      entityId: id,
      summary: `Updated project ${before.code}`,
      metadata: { changed, membersAdded: toAdd.length, membersRemoved: toRemove.length, ...(before.status !== data.status ? { status: { from: before.status, to: data.status } } : {}) },
    });
  });
  return { ...projectRow(before), ...fields, startDate: data.startDate ? new Date(`${data.startDate}T00:00:00.000Z`) : null, expectedCompletionDate: data.expectedCompletionDate ? new Date(`${data.expectedCompletionDate}T00:00:00.000Z`) : null, updatedAt: now.toDate() } as Awaited<ReturnType<Api["updateProject"]>>;
};

export const setProjectArchived: Api["setProjectArchived"] = async (actor, id, archived) => {
  if (!can(actor, "projects.archive")) throw new ForbiddenError();
  const before = await findManageable(actor, id);
  if (archived === (before.archivedAt !== null)) return { ...projectRow(before), members: [] } as Awaited<ReturnType<Api["setProjectArchived"]>>;
  const now = nowTs();
  await adminDb().runTransaction(async (tx) => {
    tx.update(ref(actor.organizationId, COL.projects, id), archived ? { archivedAt: now, archivedById: actor.id, updatedAt: now } : { archivedAt: null, archivedById: null, updatedAt: now });
    touch(tx, actor.organizationId, COL.projects);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: archived ? "project.archived" : "project.restored", entityType: "project", entityId: id, summary: `${archived ? "Archived" : "Restored"} project ${before.code}` });
  });
  return { ...projectRow(before), archivedAt: archived ? now.toDate() : null, archivedById: archived ? actor.id : null, members: [] } as Awaited<ReturnType<Api["setProjectArchived"]>>;
};

export const addStatusUpdate: Api["addStatusUpdate"] = async (actor, input) => {
  if (!can(actor, "projects.post_status")) throw new ForbiddenError();
  const parsed = statusUpdateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  const project = await findManageable(actor, parsed.data.projectId);
  if (project.archivedAt) throw new ValidationError("Archived projects cannot receive status updates. Restore the project first.");
  const id = newId();
  const now = nowTs();
  await adminDb().runTransaction(async (tx) => {
    const r = ref(actor.organizationId, COL.projects, project.id);
    tx.create(r.collection(SUB.projectStatusUpdates).doc(id), { body: parsed.data.body, authorId: actor.id, createdAt: now });
    tx.update(r, { updatedAt: now });
    touch(tx, actor.organizationId, COL.projects);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "project.status_posted", entityType: "project", entityId: project.id, summary: `Posted status update on ${project.code}` });
  });
  return { id, projectId: project.id, body: parsed.data.body, authorId: actor.id, createdAt: now.toDate() };
};

export const listStatusUpdates: Api["listStatusUpdates"] = async (actor, projectId, page = 1, pageSize = 20) => {
  const [projects, users] = await Promise.all([projectsById(actor.organizationId), usersById(actor.organizationId)]);
  const p = projects.get(projectId);
  if (!p || !projectVisible(actor, p)) throw new NotFoundError("Project");
  const sub = ref(actor.organizationId, COL.projects, projectId).collection(SUB.projectStatusUpdates);
  const [count, rows] = await Promise.all([sub.count().get(), latestStatusUpdates(actor.organizationId, projectId, pageSize, (page - 1) * pageSize)]);
  return { rows: rows.map((u) => ({ ...u, author: person(users.get(u.authorId)) ?? { id: u.authorId, fullName: "Unknown" } })), total: count.data().count, page, pageSize };
};

export const projectActivity: Api["projectActivity"] = async (actor, projectId, limit = 50) => {
  const [projects, users] = await Promise.all([projectsById(actor.organizationId), usersById(actor.organizationId)]);
  const p = projects.get(projectId);
  if (!p || !projectVisible(actor, p)) throw new NotFoundError("Project");
  const [audits, events, tasks] = await Promise.all([
    col(actor.organizationId, COL.auditLog).where("entityType", "==", "project").where("entityId", "==", projectId).orderBy("createdAt", "desc").limit(limit).get(),
    col(actor.organizationId, COL.taskActivity).where("projectId", "==", projectId).orderBy("createdAt", "desc").limit(limit * 3).get(),
    visibleTasks(actor, { projectId }),
  ]);
  const visible = new Map(tasks.map((t) => [t.id, t]));
  type Item = { id: string; at: Date; actor: string; text: string; href?: string };
  const items: Item[] = [
    ...audits.docs.map((a) => ({ id: a.id, at: toDateReq(a.get("createdAt")), actor: users.get(a.get("actorId"))?.fullName ?? "System", text: (a.get("summary") as string | null) ?? (a.get("action") as string) })),
    ...events.docs
      .filter((e) => visible.has(e.get("taskId")))
      .map((e) => {
        const t = visible.get(e.get("taskId"))!;
        return { id: e.id, at: toDateReq(e.get("createdAt")), actor: users.get(e.get("actorId"))?.fullName ?? "Unknown", text: `${t.code} ${t.title}: ${String(e.get("action")).replaceAll("_", " ").toLowerCase()}`, href: `/tasks/${t.id}` };
      }),
  ];
  return items.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, limit);
};

/** Project assignments (team tab): manager + members — Firestore version of insights/workspace.projectTeam. */
export const projectTeam: Api["projectTeam"] = async (actor, projectId) => {
  const [projects, users] = await Promise.all([projectsById(actor.organizationId), usersById(actor.organizationId)]);
  const p = projects.get(projectId);
  if (!p || !projectVisible(actor, p)) throw new NotFoundError("Project");
  const roleName = (k: string) => ROLE_LABELS[k as keyof typeof ROLE_LABELS] ?? k;
  const m = p.managerId ? users.get(p.managerId) : undefined;
  return {
    manager: m ? { id: m.id, fullName: m.fullName, designation: m.designation, role: { name: roleName(m.roleKey) } } : null,
    members: p.memberIds
      .map((uid) => ({ u: users.get(uid), addedAt: p.memberAddedAt[uid] ?? p.createdAt }))
      .filter((x) => !!x.u)
      .sort((a, b) => a.addedAt.getTime() - b.addedAt.getTime())
      .map(({ u, addedAt }) => ({ addedAt, user: { id: u!.id, fullName: u!.fullName, designation: u!.designation, employeeCode: u!.employeeCode, status: u!.status, role: { name: roleName(u!.roleKey) } } })),
  };
};
