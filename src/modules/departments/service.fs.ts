import "server-only";
import { FieldValue } from "firebase-admin/firestore";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, zodFieldErrors } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { departmentsById, usersById, visibleTasks, type DeptRec } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { allocateCode, auditTx, by, claimUnique, col, has, lower, newId, nowTs, paginate, ref, releaseUnique, touch, type SortDir } from "@/lib/firebase/store";
import { can, type Actor } from "@/lib/permissions/definitions";
import { OPEN_STATUSES, startOfToday } from "@/modules/tasks/rules";
import { userRef } from "@/modules/auth/fs-identity";
import type { Api } from "./service.types";
import { departmentInputSchema, departmentListQuerySchema, membershipSchema } from "./validation";

/** Departments on Firestore. Membership lives on the member (`users.departmentIds`), one read per member list. */

const nameTaken = () => new ConflictError("A department with this name already exists.", { name: "A department with this name already exists." });
const NAME_KIND = "department_name";

function memberCounts(users: Awaited<ReturnType<typeof usersById>>) {
  const m = new Map<string, number>();
  for (const u of users.values()) for (const d of u.departmentIds) m.set(d, (m.get(d) ?? 0) + 1);
  return m;
}

export const listDepartments: Api["listDepartments"] = async (actor, rawQuery) => {
  const query = departmentListQuerySchema.parse(rawQuery ?? {});
  const [depts, users, tasks] = await Promise.all([departmentsById(actor.organizationId), usersById(actor.organizationId), visibleTasks(actor)]);
  let rows = [...depts.values()];
  if (query.status) rows = rows.filter((d) => d.status === query.status);
  if (query.q) rows = rows.filter((d) => has(d.name, query.q!) || has(d.code, query.q!));
  rows.sort(by<DeptRec>((d) => (query.sort === "name" ? lower(d.name) : d[query.sort]), query.dir as SortDir, (d) => d.id));
  const members = memberCounts(users);
  const total = new Map<string, number>();
  const pending = new Map<string, number>();
  const completed = new Map<string, number>();
  const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const t of tasks) {
    for (const d of t.departmentIds) {
      inc(total, d);
      if (OPEN_STATUSES.includes(t.status)) inc(pending, d);
      else if (t.status === "COMPLETED") inc(completed, d);
    }
  }
  return {
    rows: paginate(rows, query.page, query.pageSize).map((d) => {
      const head = d.headId ? users.get(d.headId) : undefined;
      const counts = { members: members.get(d.id) ?? 0, tasks: total.get(d.id) ?? 0 };
      return {
        id: d.id,
        code: d.code,
        name: d.name,
        status: d.status,
        description: d.description,
        head: head ? { id: head.id, fullName: head.fullName } : null,
        _count: counts,
        memberCount: counts.members,
        taskCount: counts.tasks,
        pendingCount: pending.get(d.id) ?? 0,
        completedCount: completed.get(d.id) ?? 0,
      };
    }),
    total: rows.length,
    page: query.page,
    pageSize: query.pageSize,
    query,
  };
};

export const getDepartment: Api["getDepartment"] = async (actor, id) => {
  const [depts, users] = await Promise.all([departmentsById(actor.organizationId), usersById(actor.organizationId)]);
  const d = depts.get(id);
  if (!d) throw new NotFoundError("Department");
  const head = d.headId ? users.get(d.headId) : undefined;
  const all = [...users.values()].filter((u) => u.departmentIds.includes(id));
  const visible = can(actor, "members.view") ? all : all.filter((u) => u.id === actor.id);
  const tasks = (await visibleTasks(actor, { departmentId: id })).filter((t) => t.departmentIds.includes(id));
  const today = startOfToday();
  const open = tasks.filter((t) => OPEN_STATUSES.includes(t.status));
  return {
    department: {
      ...d,
      head: head ? { id: head.id, fullName: head.fullName, designation: head.designation } : null,
      members: visible
        .sort(by((u) => u.fullName, "asc"))
        .map((u) => ({
          departmentId: id,
          userId: u.id,
          joinedAt: u.departmentJoinedAt[id] ?? u.createdAt,
          user: { id: u.id, fullName: u.fullName, designation: u.designation, employeeCode: u.employeeCode, status: u.status, primaryDepartmentId: u.primaryDepartmentId },
        })),
      _count: { members: all.length },
    },
    counts: { total: tasks.length, pending: open.length, completed: tasks.filter((t) => t.status === "COMPLETED").length, overdue: open.filter((t) => t.dueDate && t.dueDate < today).length },
    capabilities: { canManage: can(actor, "departments.manage"), canReport: can(actor, "reports.view") },
  };
};

export const listDepartmentOptions: Api["listDepartmentOptions"] = async (actor, opts = {}) => {
  const depts = await departmentsById(actor.organizationId);
  return [...depts.values()]
    .filter((d) => !opts.activeOnly || d.status === "ACTIVE")
    .sort(by((d) => d.name, "asc"))
    .map((d) => ({ id: d.id, code: d.code, name: d.name, status: d.status }));
};

function parse(input: unknown) {
  const parsed = departmentInputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  return parsed.data;
}

async function assertHead(orgId: string, headId: string | null) {
  if (!headId) return;
  const u = (await usersById(orgId)).get(headId);
  if (u?.status !== "ACTIVE") throw new ValidationError("Department head must be an active team member.", { headId: "Select an active team member." });
}

export const createDepartment: Api["createDepartment"] = async (actor, input) => {
  if (!can(actor, "departments.manage")) throw new ForbiddenError();
  const data = parse(input);
  await assertHead(actor.organizationId, data.headId);
  const id = newId();
  const now = nowTs();
  const code = await adminDb().runTransaction(async (tx) => {
    const head = data.headId ? await tx.get(userRef(actor.organizationId, data.headId)) : null;
    const claimName = await claimUnique(tx, actor.organizationId, NAME_KIND, data.name, id, nameTaken);
    const code = await allocateCode(tx, actor.organizationId, "DEPARTMENT");
    claimName();
    tx.create(ref(actor.organizationId, COL.departments, id), { organizationId: actor.organizationId, code, name: data.name, nameLower: lower(data.name), description: data.description, headId: data.headId, status: data.status, createdAt: now, updatedAt: now });
    // The head is automatically a member of the department.
    if (head?.exists && !((head.get("departmentIds") as string[]) ?? []).includes(id)) {
      tx.update(head.ref, { departmentIds: FieldValue.arrayUnion(id), [`departmentJoinedAt.${id}`]: now, ...(head.get("primaryDepartmentId") ? {} : { primaryDepartmentId: id }), updatedAt: now });
    }
    touch(tx, actor.organizationId, COL.departments, COL.users);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "department.created", entityType: "department", entityId: id, summary: `Created department ${code} – ${data.name}` });
    return code;
  });
  return { id, code, name: data.name, organizationId: actor.organizationId, description: data.description, headId: data.headId, status: data.status, createdAt: now.toDate(), updatedAt: now.toDate() };
};

/** Keeps the task department sort keys correct after a rename. */
async function refreshDepartmentSortKeys(orgId: string, departmentId: string) {
  const [snap, depts] = await Promise.all([col(orgId, COL.tasks).where("departmentIds", "array-contains", departmentId).get(), departmentsById(orgId)]);
  for (let i = 0; i < snap.docs.length; i += 400) {
    const batch = adminDb().batch();
    for (const doc of snap.docs.slice(i, i + 400)) {
      const names = ((doc.get("departmentIds") as string[]) ?? []).map((d) => lower(depts.get(d)?.name)).filter(Boolean).sort();
      batch.update(doc.ref, { departmentSortKey: names[0] ?? null });
    }
    await batch.commit();
  }
}

export const updateDepartment: Api["updateDepartment"] = async (actor, id, input) => {
  if (!can(actor, "departments.manage")) throw new ForbiddenError();
  const data = parse(input);
  const before = (await departmentsById(actor.organizationId)).get(id);
  if (!before) throw new NotFoundError("Department");
  if (data.headId !== before.headId) await assertHead(actor.organizationId, data.headId);
  const now = nowTs();
  await adminDb().runTransaction(async (tx) => {
    const head = data.headId ? await tx.get(userRef(actor.organizationId, data.headId)) : null;
    if (lower(before.name) !== lower(data.name)) {
      (await claimUnique(tx, actor.organizationId, NAME_KIND, data.name, id, nameTaken))();
      releaseUnique(tx, actor.organizationId, NAME_KIND, before.name);
    }
    tx.update(ref(actor.organizationId, COL.departments, id), { name: data.name, nameLower: lower(data.name), description: data.description, headId: data.headId, status: data.status, updatedAt: now });
    if (head?.exists && !((head.get("departmentIds") as string[]) ?? []).includes(id)) {
      tx.update(head.ref, { departmentIds: FieldValue.arrayUnion(id), [`departmentJoinedAt.${id}`]: now, ...(head.get("primaryDepartmentId") ? {} : { primaryDepartmentId: id }), updatedAt: now });
    }
    touch(tx, actor.organizationId, COL.departments, COL.users);
    auditTx(tx, {
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: before.status !== data.status ? (data.status === "ACTIVE" ? "department.activated" : "department.deactivated") : "department.updated",
      entityType: "department",
      entityId: id,
      summary: `Updated department ${before.code}`,
    });
  });
  if (before.name !== data.name) await refreshDepartmentSortKeys(actor.organizationId, id);
  return { ...before, ...data, updatedAt: now.toDate() };
};

export const setDepartmentStatus: Api["setDepartmentStatus"] = async (actor, id, status) => {
  if (!can(actor, "departments.manage")) throw new ForbiddenError();
  const before = (await departmentsById(actor.organizationId)).get(id);
  if (!before) throw new NotFoundError("Department");
  if (before.status === status) return before;
  const now = nowTs();
  await adminDb().runTransaction(async (tx) => {
    tx.update(ref(actor.organizationId, COL.departments, id), { status, updatedAt: now });
    touch(tx, actor.organizationId, COL.departments);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: status === "ACTIVE" ? "department.activated" : "department.deactivated", entityType: "department", entityId: id, summary: `${status === "ACTIVE" ? "Activated" : "Deactivated"} department ${before.code}` });
  });
  return { ...before, status, updatedAt: now.toDate() };
};

function assertMayChangeMembership(actor: Actor, targetRole: string) {
  if (targetRole === "SUPER_ADMIN" && actor.role !== "SUPER_ADMIN") throw new ForbiddenError("Only a Super Admin can change a Super Admin's department memberships.");
}

export const addDepartmentMember: Api["addDepartmentMember"] = async (actor, input) => {
  if (!can(actor, "departments.manage")) throw new ForbiddenError();
  const parsed = membershipSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid membership.");
  const { departmentId, userId } = parsed.data;
  const [depts, users] = await Promise.all([departmentsById(actor.organizationId), usersById(actor.organizationId)]);
  const department = depts.get(departmentId);
  const user = users.get(userId);
  if (!department) throw new NotFoundError("Department");
  if (!user) throw new NotFoundError("Team member");
  assertMayChangeMembership(actor, user.roleKey);
  if (department.status !== "ACTIVE") throw new ValidationError("Members cannot be added to an inactive department.");
  if (user.status !== "ACTIVE") throw new ValidationError("Inactive team members cannot be added to a department.");
  await adminDb().runTransaction(async (tx) => {
    const u = await tx.get(userRef(actor.organizationId, userId));
    if (((u.get("departmentIds") as string[]) ?? []).includes(departmentId)) throw new ConflictError(`${user.fullName} is already a member of ${department.name}.`);
    const now = nowTs();
    tx.update(u.ref, { departmentIds: FieldValue.arrayUnion(departmentId), [`departmentJoinedAt.${departmentId}`]: now, ...(u.get("primaryDepartmentId") ? {} : { primaryDepartmentId: departmentId }), updatedAt: now });
    touch(tx, actor.organizationId, COL.users);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "department.member_added", entityType: "department", entityId: departmentId, summary: `Added ${user.fullName} to ${department.name}` });
  });
};

export const removeDepartmentMember: Api["removeDepartmentMember"] = async (actor, input) => {
  if (!can(actor, "departments.manage")) throw new ForbiddenError();
  const parsed = membershipSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid membership.");
  const { departmentId, userId } = parsed.data;
  const [depts, users] = await Promise.all([departmentsById(actor.organizationId), usersById(actor.organizationId)]);
  const department = depts.get(departmentId);
  const user = users.get(userId);
  if (!department || !user || !user.departmentIds.includes(departmentId)) throw new NotFoundError("Membership");
  assertMayChangeMembership(actor, user.roleKey);
  await adminDb().runTransaction(async (tx) => {
    const u = await tx.get(userRef(actor.organizationId, userId));
    const remaining = ((u.get("departmentIds") as string[]) ?? []).filter((d) => d !== departmentId);
    const joined = (u.get("departmentJoinedAt") ?? {}) as Record<string, FirebaseFirestore.Timestamp>;
    // Same rule as PostgreSQL: the earliest remaining membership becomes primary.
    const next = remaining.sort((a, b) => (joined[a]?.toMillis() ?? 0) - (joined[b]?.toMillis() ?? 0))[0] ?? null;
    tx.update(u.ref, {
      departmentIds: FieldValue.arrayRemove(departmentId),
      [`departmentJoinedAt.${departmentId}`]: FieldValue.delete(),
      ...(u.get("primaryDepartmentId") === departmentId ? { primaryDepartmentId: next } : {}),
      updatedAt: nowTs(),
    });
    touch(tx, actor.organizationId, COL.users);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "department.member_removed", entityType: "department", entityId: departmentId, summary: `Removed ${user.fullName} from ${department.name}` });
  });
};
