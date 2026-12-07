import "server-only";
import { randomUUID } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, zodFieldErrors } from "@/lib/errors";
import { adminAuth, adminDb } from "@/lib/firebase/admin";
import { departmentsById, memberManageable, memberVisible, projectVisible, projectsById, usersById, visibleTasks, type UserRec } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { allocateCode, audit, auditTx, by, col, has, lower, nowTs, paginate, touch, type SortDir } from "@/lib/firebase/store";
import { ROLE_LABELS, can, type Actor, type RoleKey } from "@/lib/permissions/definitions";
import { OPEN_STATUSES, startOfToday } from "@/modules/tasks/rules";
import { createAdminResetLink } from "@/modules/auth/service";
import { loginRef, revokeUserSessions, userRef } from "@/modules/auth/fs-identity";
import type { Api } from "./service.types";
import { memberCreateSchema, memberListQuerySchema, memberPasswordResetSchema, memberUpdateSchema } from "./validation";

/**
 * Team members on Firebase. One identity per employee: Firebase Auth account (credential,
 * disabled flag, `orgId` claim) + `orgs/{org}/users/{uid}` profile. Employees only ever use
 * WATCON — accounts are created here by administrators, never in the Firebase Console.
 */

const role = (k: RoleKey) => ({ key: k, name: ROLE_LABELS[k] });
const emailTaken = () => new ConflictError("An account with this email already exists.", { email: "An account with this email already exists." });
const usernameTaken = () => new ConflictError("This username is already taken.", { username: "This username is already taken." });

export const listMembers: Api["listMembers"] = async (actor, rawQuery) => {
  const query = memberListQuerySchema.parse(rawQuery ?? {});
  const [users, depts, tasks] = await Promise.all([usersById(actor.organizationId), departmentsById(actor.organizationId), visibleTasks(actor)]);
  let rows = [...users.values()].filter((u) => memberVisible(actor, u));
  if (query.status) rows = rows.filter((u) => u.status === query.status);
  if (query.role) rows = rows.filter((u) => u.roleKey === query.role);
  if (query.departmentId) rows = rows.filter((u) => u.departmentIds.includes(query.departmentId!));
  if (query.q) {
    const q = query.q;
    rows = rows.filter((u) => has(u.fullName, q) || has(u.email, q) || has(u.employeeCode, q) || has(u.designation, q) || (u.phone ?? "").includes(q));
  }
  rows.sort(by<UserRec>((u) => (query.sort === "fullName" ? lower(u.fullName) : u[query.sort]), query.dir as SortDir, (u) => u.id));
  const page = paginate(rows, query.page, query.pageSize);
  const active = new Map<string, number>();
  const completed = new Map<string, number>();
  for (const t of tasks) {
    for (const uid of t.assigneeIds) {
      if (OPEN_STATUSES.includes(t.status)) active.set(uid, (active.get(uid) ?? 0) + 1);
      else if (t.status === "COMPLETED") completed.set(uid, (completed.get(uid) ?? 0) + 1);
    }
  }
  const dept = (id: string | null) => (id && depts.get(id) ? { id, name: depts.get(id)!.name } : null);
  return {
    rows: page.map((u) => ({
      id: u.id,
      employeeCode: u.employeeCode,
      fullName: u.fullName,
      email: u.email,
      phone: u.phone,
      designation: u.designation,
      status: u.status,
      role: role(u.roleKey),
      primaryDepartment: dept(u.primaryDepartmentId),
      departmentMembership: u.departmentIds.map((id) => ({ department: dept(id)! })).filter((m) => m.department),
      activeTasks: active.get(u.id) ?? 0,
      completedTasks: completed.get(u.id) ?? 0,
    })),
    total: rows.length,
    page: query.page,
    pageSize: query.pageSize,
    query,
  };
};

export const getMember: Api["getMember"] = async (actor, id) => {
  const [users, depts, projects] = await Promise.all([usersById(actor.organizationId), departmentsById(actor.organizationId), projectsById(actor.organizationId)]);
  const u = users.get(id);
  if (!u || !memberVisible(actor, u)) throw new NotFoundError("Team member");
  const tasks = (await visibleTasks(actor, { assigneeId: id })).filter((t) => t.assigneeIds.includes(id));
  const today = startOfToday();
  const open = tasks.filter((t) => OPEN_STATUSES.includes(t.status));
  const memberProjects = [...projects.values()]
    .filter((p) => projectVisible(actor, p) && (p.memberIds.includes(id) || p.managerId === id || (p.taskAssigneeCounts[id] ?? 0) > 0))
    .sort(by((p) => p.name, "asc"))
    .slice(0, 100)
    .map((p) => ({ id: p.id, code: p.code, name: p.name, status: p.status }));
  const manageable = memberManageable(actor, u);
  const isSelf = actor.id === id;
  return {
    member: {
      id: u.id,
      employeeCode: u.employeeCode,
      fullName: u.fullName,
      email: u.email,
      username: u.username,
      phone: u.phone,
      whatsappNumber: u.whatsappNumber,
      designation: u.designation,
      joiningDate: u.joiningDate,
      status: u.status,
      lastLoginAt: u.lastLoginAt,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      role: role(u.roleKey),
      primaryDepartmentId: u.primaryDepartmentId,
      primaryDepartment: u.primaryDepartmentId && depts.get(u.primaryDepartmentId) ? { id: u.primaryDepartmentId, name: depts.get(u.primaryDepartmentId)!.name } : null,
      departmentMembership: u.departmentIds
        .filter((d) => depts.has(d))
        .map((d) => {
          const x = depts.get(d)!;
          return { joinedAt: u.departmentJoinedAt[d] ?? u.createdAt, department: { id: x.id, name: x.name, code: x.code, status: x.status } };
        })
        .sort(by((m) => m.department.name, "asc")),
    },
    counts: { total: tasks.length, pending: open.length, completed: tasks.filter((t) => t.status === "COMPLETED").length, overdue: open.filter((t) => t.dueDate && t.dueDate < today).length },
    projects: memberProjects,
    capabilities: {
      canEdit: manageable,
      canChangeStatus: manageable && !isSelf,
      canResetAccess: manageable && !isSelf,
      canReport: can(actor, "reports.view") || (isSelf && can(actor, "reports.own")),
      isSelf,
    },
  };
};

export const listMemberOptions: Api["listMemberOptions"] = async (actor) => {
  if (!(can(actor, "tasks.create") || can(actor, "tasks.manage") || can(actor, "members.view") || can(actor, "departments.manage") || can(actor, "projects.edit"))) return [];
  const users = await usersById(actor.organizationId);
  return [...users.values()]
    .filter((u) => u.status === "ACTIVE")
    .sort(by((u) => u.fullName, "asc"))
    .map((u) => ({ id: u.id, fullName: u.fullName, employeeCode: u.employeeCode, designation: u.designation, departmentIds: u.departmentIds }));
};

async function assertActiveDepartments(orgId: string, ids: string[]) {
  if (!ids.length) return;
  const depts = await departmentsById(orgId);
  if (ids.some((i) => depts.get(i)?.status !== "ACTIVE")) {
    throw new ValidationError("Selected departments must be active.", { additionalDepartmentIds: "One or more selected departments are inactive or do not exist." });
  }
}

function assertRoleAllowed(actor: Actor, r: RoleKey) {
  if ((r === "ADMIN" || r === "SUPER_ADMIN") && !can(actor, "users.manage_admins")) throw new ForbiddenError("Only a Super Admin can create or promote administrators.");
}

const authCode = (e: unknown) => (typeof e === "object" && e && "code" in e ? String((e as { code: unknown }).code) : "");

/** Keeps the denormalised assignee sort key of this member's tasks correct after a rename. */
async function refreshAssigneeSortKeys(orgId: string, userId: string) {
  const [snap, users] = await Promise.all([col(orgId, COL.tasks).where("assigneeIds", "array-contains", userId).get(), usersById(orgId)]);
  for (let i = 0; i < snap.docs.length; i += 400) {
    const batch = adminDb().batch();
    for (const d of snap.docs.slice(i, i + 400)) {
      const names = ((d.get("assigneeIds") as string[]) ?? []).map((u) => lower(users.get(u)?.fullName)).filter(Boolean).sort();
      batch.update(d.ref, { assigneeSortKey: names[0] ?? null });
    }
    await batch.commit();
  }
}

export const createMember: Api["createMember"] = async (actor, input) => {
  if (!can(actor, "members.manage")) throw new ForbiddenError();
  const parsed = memberCreateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  const data = parsed.data;
  assertRoleAllowed(actor, data.role);
  const departmentIds = [...new Set([...(data.primaryDepartmentId ? [data.primaryDepartmentId] : []), ...data.additionalDepartmentIds])];
  await assertActiveDepartments(actor.organizationId, departmentIds);
  const [userSnap, emailSnap] = await adminDb().getAll(loginRef("username", data.username), loginRef("email", data.email));
  if (emailSnap.exists) throw emailTaken();
  if (userSnap.exists) throw usernameTaken();

  // 1) Firebase Auth account (enforces global email uniqueness); 2) profile + guards in one transaction.
  const uid = randomUUID();
  try {
    await adminAuth().createUser({ uid, email: data.email, password: data.password, displayName: data.fullName, disabled: false, emailVerified: false });
  } catch (e) {
    if (authCode(e) === "auth/email-already-exists") throw emailTaken();
    throw e;
  }
  try {
    await adminAuth().setCustomUserClaims(uid, { orgId: actor.organizationId });
    const now = nowTs();
    const code = await adminDb().runTransaction(async (tx) => {
      const [u, e] = await tx.getAll(loginRef("username", data.username), loginRef("email", data.email));
      if (u.exists) throw usernameTaken();
      if (e.exists) throw emailTaken();
      const employeeCode = await allocateCode(tx, actor.organizationId, "EMPLOYEE");
      tx.create(loginRef("username", data.username), { uid, orgId: actor.organizationId, kind: "username" });
      tx.create(loginRef("email", data.email), { uid, orgId: actor.organizationId, kind: "email" });
      tx.create(userRef(actor.organizationId, uid), {
        organizationId: actor.organizationId,
        employeeCode,
        fullName: data.fullName,
        fullNameLower: lower(data.fullName),
        email: data.email,
        username: data.username,
        phone: data.phone,
        whatsappNumber: data.whatsappNumber,
        designation: data.designation,
        joiningDate: data.joiningDate,
        roleKey: data.role,
        status: "ACTIVE",
        mustChangePassword: true,
        passwordChangedAt: null,
        lastLoginAt: null,
        primaryDepartmentId: data.primaryDepartmentId ?? departmentIds[0] ?? null,
        departmentIds,
        departmentJoinedAt: Object.fromEntries(departmentIds.map((d) => [d, now])),
        createdById: actor.id,
        createdAt: now,
        updatedAt: now,
      });
      touch(tx, actor.organizationId, COL.users);
      auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "user.created", entityType: "user", entityId: uid, summary: `Created ${data.role === "ADMIN" ? "administrator" : "team member"} ${employeeCode} – ${data.fullName}`, metadata: { role: data.role } });
      return employeeCode;
    });
    return { id: uid, employeeCode: code, fullName: data.fullName } as Awaited<ReturnType<Api["createMember"]>>;
  } catch (e) {
    // Never leave an Auth account without a profile.
    await adminAuth().deleteUser(uid).catch(() => undefined);
    throw e;
  }
};

async function findManageable(actor: Actor, id: string): Promise<UserRec> {
  const u = (await usersById(actor.organizationId)).get(id);
  if (!u) throw new NotFoundError("Team member");
  if (!memberManageable(actor, u)) {
    if (memberVisible(actor, u)) throw new ForbiddenError();
    throw new NotFoundError("Team member");
  }
  return u;
}

export const updateMember: Api["updateMember"] = async (actor, id, input) => {
  const parsed = memberUpdateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  const data = parsed.data;
  const before = await findManageable(actor, id);
  const roleChanged = before.roleKey !== data.role;
  if (roleChanged) {
    if (before.roleKey === "SUPER_ADMIN") throw new ForbiddenError("A Super Admin's role cannot be changed from the application.");
    if (data.role === "SUPER_ADMIN") throw new ForbiddenError("Super Admin accounts can only be created with the secure bootstrap procedure.");
    if (actor.id === id) throw new ForbiddenError("You cannot change your own role.");
    assertRoleAllowed(actor, data.role);
    if (!can(actor, "users.manage_admins")) throw new ForbiddenError();
  }
  const departmentIds = [...new Set([...(data.primaryDepartmentId ? [data.primaryDepartmentId] : []), ...data.additionalDepartmentIds])];
  const toAdd = departmentIds.filter((d) => !before.departmentIds.includes(d));
  const toRemove = before.departmentIds.filter((d) => !departmentIds.includes(d));
  await assertActiveDepartments(actor.organizationId, toAdd);
  const emailChanged = before.email !== data.email;
  const usernameChanged = before.username !== data.username;

  if (emailChanged) {
    if ((await loginRef("email", data.email).get()).exists) throw emailTaken();
    try {
      await adminAuth().updateUser(id, { email: data.email });
    } catch (e) {
      if (authCode(e) === "auth/email-already-exists") throw emailTaken();
      throw e;
    }
  }
  try {
    const now = nowTs();
    await adminDb().runTransaction(async (tx) => {
      const [newUser, newEmail] = await tx.getAll(loginRef("username", data.username), loginRef("email", data.email));
      if (usernameChanged && newUser.exists) throw usernameTaken();
      if (emailChanged && newEmail.exists) throw emailTaken();
      if (usernameChanged) {
        tx.delete(loginRef("username", before.username));
        tx.create(loginRef("username", data.username), { uid: id, orgId: actor.organizationId, kind: "username" });
      }
      if (emailChanged) {
        tx.delete(loginRef("email", before.email));
        tx.create(loginRef("email", data.email), { uid: id, orgId: actor.organizationId, kind: "email" });
      }
      tx.update(userRef(actor.organizationId, id), {
        fullName: data.fullName,
        fullNameLower: lower(data.fullName),
        email: data.email,
        username: data.username,
        phone: data.phone,
        whatsappNumber: data.whatsappNumber,
        designation: data.designation,
        joiningDate: data.joiningDate,
        primaryDepartmentId: data.primaryDepartmentId ?? departmentIds[0] ?? null,
        departmentIds,
        ...Object.fromEntries(toAdd.map((d) => [`departmentJoinedAt.${d}`, now])),
        ...Object.fromEntries(toRemove.map((d) => [`departmentJoinedAt.${d}`, FieldValue.delete()])),
        ...(roleChanged ? { roleKey: data.role } : {}),
        updatedAt: now,
      });
      touch(tx, actor.organizationId, COL.users);
      auditTx(tx, {
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: roleChanged ? "user.role_changed" : "user.updated",
        entityType: "user",
        entityId: id,
        summary: roleChanged ? `Changed role of ${data.fullName} from ${before.roleKey} to ${data.role}` : `Updated team member ${before.employeeCode}`,
        metadata: { departmentsAdded: toAdd.length, departmentsRemoved: toRemove.length },
      });
    });
  } catch (e) {
    if (emailChanged) await adminAuth().updateUser(id, { email: before.email }).catch(() => undefined);
    throw e;
  }
  if (before.fullName !== data.fullName) {
    await adminAuth().updateUser(id, { displayName: data.fullName }).catch(() => undefined);
    await refreshAssigneeSortKeys(actor.organizationId, id);
  }
  // A role change must take effect immediately; an identity change invalidates emailed reset links
  // (Firebase reset codes are bound to the old email and stop working after the change).
  if (roleChanged) await revokeUserSessions(actor.organizationId, id);
  return { id, employeeCode: before.employeeCode, fullName: data.fullName } as Awaited<ReturnType<Api["updateMember"]>>;
};

async function findManageableOther(actor: Actor, id: string) {
  if (actor.id === id) throw new ForbiddenError("You cannot perform this action on your own account.");
  return findManageable(actor, id);
}

export const setMemberStatus: Api["setMemberStatus"] = async (actor, id, status) => {
  const user = await findManageableOther(actor, id);
  const result = { id, fullName: user.fullName, status } as Awaited<ReturnType<Api["setMemberStatus"]>>;
  if (user.status === status) return result;
  if (status === "INACTIVE" && user.roleKey === "SUPER_ADMIN") {
    const others = [...(await usersById(actor.organizationId)).values()].filter((u) => u.id !== id && u.status === "ACTIVE" && u.roleKey === "SUPER_ADMIN");
    if (!others.length) throw new ValidationError("The last active Super Admin cannot be deactivated.");
  }
  // Firebase Auth first: a disabled account cannot sign in or refresh, even outside WATCON.
  await adminAuth().updateUser(id, { disabled: status === "INACTIVE" });
  await adminDb().runTransaction(async (tx) => {
    tx.update(userRef(actor.organizationId, id), { status, updatedAt: nowTs() });
    touch(tx, actor.organizationId, COL.users);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: status === "ACTIVE" ? "user.activated" : "user.deactivated", entityType: "user", entityId: id, summary: `${status === "ACTIVE" ? "Activated" : "Deactivated"} ${user.fullName}` });
  });
  if (status === "INACTIVE") await revokeUserSessions(actor.organizationId, id);
  return result;
};

export const issueMemberResetLink: Api["issueMemberResetLink"] = async (actor, id) => {
  const user = await findManageableOther(actor, id);
  if (user.status !== "ACTIVE") throw new ValidationError("Activate the account before resetting its access.");
  const link = await createAdminResetLink(id);
  await revokeUserSessions(actor.organizationId, id);
  await audit({ organizationId: actor.organizationId, actorId: actor.id, action: "user.reset_link_issued", entityType: "user", entityId: id, summary: `Issued password reset link for ${user.fullName}` });
  return link;
};

export const resetMemberPassword: Api["resetMemberPassword"] = async (actor, id, input) => {
  const parsed = memberPasswordResetSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  const user = await findManageableOther(actor, id);
  await adminAuth().updateUser(id, { password: parsed.data.password });
  await revokeUserSessions(actor.organizationId, id);
  await adminDb().runTransaction(async (tx) => {
    tx.update(userRef(actor.organizationId, id), { mustChangePassword: true, updatedAt: nowTs() });
    touch(tx, actor.organizationId, COL.users);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "user.password_reset_by_admin", entityType: "user", entityId: id, summary: `Reset password for ${user.fullName}` });
  });
  return { id, fullName: user.fullName } as Awaited<ReturnType<Api["resetMemberPassword"]>>;
};
