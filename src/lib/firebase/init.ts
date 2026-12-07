import "server-only";
import { randomUUID } from "node:crypto";
import { passwordPolicy } from "@/lib/auth/password-policy";
import { formatCode, type CodeScopeKey } from "@/lib/codes";
import { DOC_TYPE_KEYS, fiscalYearOf } from "@/lib/doc-numbering";
import { PERMISSIONS, ROLE_KEYS, ROLE_LABELS, defaultPermissionsFor, isSuperAdminOnly } from "@/lib/permissions/definitions";
import { adminAuth, adminDb } from "./admin";
import { COL, TOP, ids, orgPath } from "./paths";
import { auditTx, lower, nowTs, ref, touch } from "./store";
import { loginRef, userRef } from "@/modules/auth/fs-identity";
import { ensureSystemLocationsFs } from "@/modules/inventory/masters.fs";

/**
 * Fresh Firestore database initialization — secure and idempotent (safe to run again).
 *
 *  1. Organization (one per installation; id kept in `system/bootstrap`).
 *  2. Roles & permissions from the code catalogue (same rules as PostgreSQL `syncRbac`):
 *     missing roles get their defaults; customised roles keep their grants and only receive
 *     permissions that are new to this database; super-admin-only permissions are removed
 *     from every other role; SUPER_ADMIN always holds everything.
 *  3. Essential settings (`settings/org`, PostgreSQL defaults) — existing values are kept.
 *  4. Counters: business codes (PRJ, TSK, EMP …) and document numbers for the current
 *     financial year, created at 0 when missing — never reset.
 *  5. System stock locations (central warehouse, in-transit, quarantine).
 *  6. The first Super Admin — only if no Super Admin exists yet, guarded by a transaction on
 *     `system/bootstrap`, so a second run (or two concurrent runs) can never create another one.
 *
 * Creates no business records. Never logs passwords; the caller supplies credentials from
 * the environment.
 */
export type InitInput = {
  orgName: string;
  admin?: { name: string; email: string; username: string; password: string } | null;
  /**
   * Test support only (tests/firebase-cloud): create a SEPARATE organization with its own bootstrap record, leaving the
   * installation's organization (`system/bootstrap`) untouched. Every document is namespaced under `orgs/{orgId}`, so
   * suites that need "a fresh company" get one without wiping anything. Needs the cloud-test marker (see assertCloudTestAllowed).
   */
  isolated?: boolean;
};

export type InitResult = {
  orgId: string;
  orgCreated: boolean;
  rolesCreated: string[];
  settingsCreated: boolean;
  countersCreated: number;
  superAdmin: "created" | "exists" | "skipped";
};

const CODE_SCOPES: CodeScopeKey[] = ["PROJECT", "TASK", "DEPARTMENT", "EMPLOYEE", "ITEM", "BRAND", "STOCK_TXN", "PARTY", "LOCATION"];

const ROLE_DESCRIPTIONS: Record<(typeof ROLE_KEYS)[number], string> = {
  SUPER_ADMIN: "Full company-wide control, including administrators, roles and security settings.",
  ADMIN: "Manages projects, departments, team members, tasks and commercial records within granted permissions.",
  USER: "Views and updates their own assigned tasks.",
  PROJECT_MANAGER: "Runs projects: requirements, requisitions, site receipts, running bills and project accounts.",
  SITE_ENGINEER: "Captures site receipts, consumption, requisitions and measurements for their projects.",
  PURCHASE: "Suppliers, rate enquiries, quotations and purchase orders.",
  STOREKEEPER: "Stock, reservations, transfers, challans and GRN posting.",
  ACCOUNTS: "Supplier bills, payments, client invoices, receipts and project accounts.",
  VIEWER: "Read-only management view of all projects, commercial records and reports.",
};

export const DEFAULT_SETTINGS = {
  gstin: null,
  pan: null,
  stateCode: null,
  enforceSegregation: true,
  allowReceiptOnUnapprovedPo: false,
  billMatchMode: "THREE_WAY",
  receiptTolerancePct: 0,
  rateTolerancePct: 0,
  poTerms: null,
  advanceDocument: "PROFORMA",
  internalInvoicing: false,
  series: {},
  approvalLimits: {},
} as const;

export function validateAdmin(a: NonNullable<InitInput["admin"]>): void {
  if (!a.name || a.name.length < 2) throw new Error("Super Admin name is required.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a.email)) throw new Error("Super Admin email is not valid.");
  if (!/^[a-z0-9._-]{3,40}$/.test(a.username)) throw new Error("Super Admin username must be 3-40 chars: a-z 0-9 . _ -");
  const pw = passwordPolicy.safeParse(a.password);
  if (!pw.success) throw new Error(`Super Admin password: ${pw.error.issues[0]?.message}`);
}

const bootRef = (bootId: string) => adminDb().collection(TOP.system).doc(bootId);

async function ensureOrg(orgName: string, bootId = "bootstrap"): Promise<{ orgId: string; created: boolean; bootId: string }> {
  const boot = bootRef(bootId);
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(boot);
    const existing = snap.get("orgId") as string | undefined;
    if (existing) return { orgId: existing, created: false, bootId };
    const orgId = randomUUID();
    const now = nowTs();
    tx.set(boot, { orgId, createdAt: now }, { merge: true });
    tx.create(adminDb().doc(orgPath(orgId)), { name: orgName, legalName: null, address: null, phone: null, email: null, logoDataUrl: null, createdAt: now, updatedAt: now });
    return { orgId, created: true, bootId };
  });
}

async function syncRoles(orgId: string): Promise<string[]> {
  const rbacRef = adminDb().doc(`${orgPath(orgId)}/meta/rbac`);
  return adminDb().runTransaction(async (tx) => {
    const [rbac, ...roles] = await tx.getAll(rbacRef, ...ROLE_KEYS.map((k) => ref(orgId, COL.roles, k)));
    const known = new Set((rbac!.get("knownPermissions") as string[] | undefined) ?? []);
    const created: string[] = [];
    const now = nowTs();
    ROLE_KEYS.forEach((key, i) => {
      const snap = roles[i]!;
      const defaults = defaultPermissionsFor(key) as string[];
      let grants: string[];
      if (key === "SUPER_ADMIN") grants = defaults;
      else if (!snap.exists) grants = defaults;
      else {
        const current = (snap.get("permissions") as string[] | undefined) ?? [];
        grants = [...new Set([...current, ...defaults.filter((g) => !known.has(g))])];
      }
      if (key !== "SUPER_ADMIN") grants = grants.filter((g) => !isSuperAdminOnly(g));
      if (!snap.exists) created.push(key);
      tx.set(ref(orgId, COL.roles, key), { key, name: ROLE_LABELS[key], description: ROLE_DESCRIPTIONS[key], isSystem: true, permissions: grants, updatedAt: now, ...(snap.exists ? {} : { createdAt: now }) }, { merge: true });
    });
    tx.set(rbacRef, { knownPermissions: PERMISSIONS.map((p) => p.key), syncedAt: now }, { merge: true });
    return created;
  });
}

async function ensureSettings(orgId: string): Promise<boolean> {
  const r = ref(orgId, COL.settings, "org");
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(r);
    const missing = Object.fromEntries(Object.entries(DEFAULT_SETTINGS).filter(([k]) => snap.get(k) === undefined));
    if (Object.keys(missing).length) tx.set(r, { ...missing, updatedAt: nowTs() }, { merge: true });
    return !snap.exists;
  });
}

async function ensureCounters(orgId: string, today = new Date()): Promise<number> {
  const fy = fiscalYearOf(today);
  const wanted = [
    ...CODE_SCOPES.map((scope) => ({ id: ids.counter(`CODE_${scope}`, "ALL"), data: { kind: "code", scope } })),
    ...DOC_TYPE_KEYS.map((docType) => ({ id: ids.counter(docType, fy), data: { kind: "document", docType, fiscalYear: fy } })),
  ];
  return adminDb().runTransaction(async (tx) => {
    const snaps = await tx.getAll(...wanted.map((w) => ref(orgId, COL.counters, w.id)));
    let created = 0;
    snaps.forEach((s, i) => {
      if (s.exists) return;
      tx.create(ref(orgId, COL.counters, wanted[i]!.id), { ...wanted[i]!.data, value: 0, updatedAt: nowTs() });
      created += 1;
    });
    return created;
  });
}

async function ensureSuperAdmin(orgId: string, admin: NonNullable<InitInput["admin"]>, bootId = "bootstrap"): Promise<"created" | "exists"> {
  const boot = bootRef(bootId);
  const existing = await adminDb().collection(`${orgPath(orgId)}/${COL.users}`).where("roleKey", "==", "SUPER_ADMIN").limit(1).get();
  if (!existing.empty || (await boot.get()).get("superAdminUid")) return "exists";
  validateAdmin(admin);
  const email = admin.email.trim().toLowerCase();
  const username = admin.username.trim().toLowerCase();
  const [u, e] = await adminDb().getAll(loginRef("username", username), loginRef("email", email));
  if (u.exists || e.exists) throw new Error("This username or email is already used by another WATCON account.");

  const uid = randomUUID();
  await adminAuth().createUser({ uid, email, password: admin.password, displayName: admin.name, emailVerified: false, disabled: false });
  try {
    await adminAuth().setCustomUserClaims(uid, { orgId });
    const outcome = await adminDb().runTransaction(async (tx) => {
      const [bootSnap, counter, lu, le] = await tx.getAll(boot, ref(orgId, COL.counters, ids.counter("CODE_EMPLOYEE", "ALL")), loginRef("username", username), loginRef("email", email));
      if (bootSnap!.get("superAdminUid")) return "exists" as const;
      if (lu!.exists || le!.exists) throw new Error("This username or email is already used by another WATCON account.");
      const value = ((counter!.get("value") as number | undefined) ?? 0) + 1;
      const now = nowTs();
      tx.set(counter!.ref, { kind: "code", scope: "EMPLOYEE", value, updatedAt: now }, { merge: true });
      tx.set(boot, { superAdminUid: uid, superAdminCreatedAt: now }, { merge: true });
      tx.create(loginRef("username", username), { uid, orgId, kind: "username" });
      tx.create(loginRef("email", email), { uid, orgId, kind: "email" });
      tx.create(userRef(orgId, uid), {
        organizationId: orgId,
        employeeCode: formatCode("EMPLOYEE", value),
        fullName: admin.name,
        fullNameLower: lower(admin.name),
        email,
        username,
        phone: null,
        whatsappNumber: null,
        designation: null,
        joiningDate: null,
        roleKey: "SUPER_ADMIN",
        status: "ACTIVE",
        mustChangePassword: false,
        passwordChangedAt: now,
        lastLoginAt: null,
        primaryDepartmentId: null,
        departmentIds: [],
        departmentJoinedAt: {},
        createdById: null,
        createdAt: now,
        updatedAt: now,
      });
      touch(tx, orgId, COL.users);
      auditTx(tx, { organizationId: orgId, actorId: null, action: "user.bootstrap_super_admin", entityType: "user", entityId: uid, summary: `Bootstrapped Super Admin ${admin.name}` });
      return "created" as const;
    });
    if (outcome === "exists") await adminAuth().deleteUser(uid).catch(() => undefined);
    return outcome;
  } catch (err) {
    await adminAuth().deleteUser(uid).catch(() => undefined);
    throw err;
  }
}

export async function initializeFirebase(input: InitInput): Promise<InitResult> {
  let bootId = "bootstrap";
  if (input.isolated) {
    const { assertCloudTestAllowed } = await import("./test-guard");
    await assertCloudTestAllowed();
    bootId = `bootstrap_test_${randomUUID()}`;
  }
  const { orgId, created } = await ensureOrg(input.orgName.trim() || "Company", bootId);
  const rolesCreated = await syncRoles(orgId);
  const settingsCreated = await ensureSettings(orgId);
  const countersCreated = await ensureCounters(orgId);
  await ensureSystemLocationsFs(orgId);
  const superAdmin = input.admin ? await ensureSuperAdmin(orgId, input.admin, bootId) : "skipped";
  return { orgId, orgCreated: created, rolesCreated, settingsCreated, countersCreated, superAdmin };
}
