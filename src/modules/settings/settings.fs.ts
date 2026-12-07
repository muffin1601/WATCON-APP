import "server-only";
import { z } from "zod";
import { FieldValue } from "firebase-admin/firestore";
import { BrandImageError, brandRefOf, brandUrl, isBrandUrl, storeBrandImage, type BrandKind, type BrandRef } from "@/lib/firebase/branding";
import { DOC_TYPES, DOC_TYPE_KEYS, type DocType } from "@/lib/doc-numbering";
import { ForbiddenError, ValidationError, zodFieldErrors } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { dec, enc } from "@/lib/firebase/numbers";
import { usersById } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, nowTs, orgRef, ref, str, toDateReq } from "@/lib/firebase/store";
import { EDITABLE_ROLE_KEYS, PERMISSIONS, ROLE_KEYS, ROLE_LABELS, can, isPermissionKey, isSuperAdminOnly, type RoleKey } from "@/lib/permissions/definitions";
import { parseInput, requirePermission, type CommercialSettings } from "@/modules/commercial/core";
import { effectivePermissions } from "@/modules/auth/fs-identity";
import type { Api as BrandingApi } from "./branding.types";
import type { Api as CommercialApi } from "./commercial.types";
import type { Api as ServiceApi } from "./service.types";
import { brandingSchema } from "./branding.shared";
import { limitSchema, seriesSchema, settingsSchema } from "./commercial.shared";
import { companySchema } from "./service.shared";

/**
 * Company settings on Firestore.
 *  - `orgs/{org}` — company profile (name, legal name, address, logo …)
 *  - `orgs/{org}/settings/org` — tax identity, policy switches, letterhead, numbering series
 *    (`series.{docType}`) and approval ceilings (`approvalLimits.{ROLE}__{DOC}` in paise)
 *  - `orgs/{org}/roles/{ROLE}` — permission grants
 * Tolerance percentages are stored as scaled integers (pct ×100).
 */

const settingsRef = (orgId: string) => ref(orgId, COL.settings, "org");

export async function orgRecord(orgId: string) {
  const snap = await orgRef(orgId).get();
  if (!snap.exists) throw new Error("Organization not initialized (run the Firebase init script)");
  const d = snap.data()!;
  // The logo is a Cloud Storage object (logoRef): screens get a small cacheable URL, never inline base64.
  // logoDataUrl (a legacy inline image) is still honoured when present.
  const logo = brandRefOf(d.logoRef);
  return { id: orgId, name: d.name as string, legalName: str(d.legalName), address: str(d.address), phone: str(d.phone), email: str(d.email), logoDataUrl: logo ? brandUrl("logo", logo) : str(d.logoDataUrl), createdAt: toDateReq(d.createdAt), updatedAt: toDateReq(d.updatedAt) };
}

/**
 * Brand image field → untouched (the form echoes our own URL back), removed (empty) or replaced (a new data URL,
 * stored in Cloud Storage BEFORE the document transaction; content-addressed, so a failed transaction leaves only
 * an unreferenced object, never a half-updated record).
 */
async function brandChange(orgId: string, kind: BrandKind, value: unknown): Promise<{ keep: true } | { keep: false; ref: BrandRef | null }> {
  if (isBrandUrl(value)) return { keep: true };
  if (!value) return { keep: false, ref: null };
  try {
    return { keep: false, ref: await storeBrandImage(orgId, kind, String(value)) };
  } catch (e) {
    if (e instanceof BrandImageError) throw new ValidationError(e.message, { [kind === "logo" ? "logoDataUrl" : kind + "DataUrl"]: e.message });
    throw e;
  }
}

export const getOrganization: ServiceApi["getOrganization"] = async (organizationId) => orgRecord(organizationId);

export const updateCompany: ServiceApi["updateCompany"] = async (actor, input) => {
  if (!can(actor, "settings.company")) throw new ForbiddenError();
  const raw = (input ?? {}) as Record<string, unknown>;
  const parsed = companySchema.safeParse(isBrandUrl(raw.logoDataUrl) ? { ...raw, logoDataUrl: null } : input);
  if (!parsed.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(parsed.error.issues));
  const logo = await brandChange(actor.organizationId, "logo", isBrandUrl(raw.logoDataUrl) ? raw.logoDataUrl : parsed.data.logoDataUrl);
  const { logoDataUrl: inline, ...profile } = parsed.data;
  void inline;
  await adminDb().runTransaction(async (tx) => {
    tx.update(orgRef(actor.organizationId), { ...profile, ...(logo.keep ? {} : { logoRef: logo.ref, logoDataUrl: null }), updatedAt: nowTs() });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "organization.updated", entityType: "organization", entityId: actor.organizationId, summary: "Updated company settings" });
  });
  return orgRecord(actor.organizationId);
};

export const getRoleMatrix: ServiceApi["getRoleMatrix"] = async (organizationId) => {
  if (!organizationId) throw new Error("getRoleMatrix needs the organization on Firestore");
  const snaps = await adminDb().getAll(...ROLE_KEYS.map((k) => ref(organizationId, COL.roles, k)));
  return {
    permissions: PERMISSIONS.map((p) => ({ key: p.key, name: p.name, group: p.group, description: p.description, superAdminOnly: isSuperAdminOnly(p.key) })),
    roles: snaps.map((s, i) => ({ key: ROLE_KEYS[i]!, name: ROLE_LABELS[ROLE_KEYS[i]!], granted: effectivePermissions(ROLE_KEYS[i]!, s.get("permissions")) })).sort((a, b) => a.key.localeCompare(b.key)),
  };
};

const roleUpdateSchema = z.object({ role: z.enum(EDITABLE_ROLE_KEYS as [string, ...string[]]), permissions: z.array(z.string()).max(200) });

export const updateRolePermissions: ServiceApi["updateRolePermissions"] = async (actor, input) => {
  if (!can(actor, "settings.roles")) throw new ForbiddenError();
  const parsed = roleUpdateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid role update.");
  const keys = [...new Set(parsed.data.permissions)];
  for (const k of keys) {
    if (!isPermissionKey(k)) throw new ValidationError(`Unknown permission: ${k}`);
    if (isSuperAdminOnly(k)) throw new ForbiddenError(`"${k}" can only be held by a Super Admin.`);
  }
  const roleKey = parsed.data.role as Exclude<RoleKey, "SUPER_ADMIN">;
  await adminDb().runTransaction(async (tx) => {
    tx.set(ref(actor.organizationId, COL.roles, roleKey), { key: roleKey, name: ROLE_LABELS[roleKey], permissions: keys, updatedAt: nowTs() }, { merge: true });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "role.permissions_updated", entityType: "role", entityId: roleKey, summary: `Updated ${ROLE_LABELS[roleKey]} permissions`, metadata: { permissions: keys } });
  });
};

export const listAuditLogs: ServiceApi["listAuditLogs"] = async (actor, opts) => {
  if (!can(actor, "audit.view")) throw new ForbiddenError();
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(100, Math.max(10, opts.pageSize ?? 50));
  let q: FirebaseFirestore.Query = col(actor.organizationId, COL.auditLog);
  if (opts.entityType) q = q.where("entityType", "==", opts.entityType);
  q = q.orderBy("createdAt", "desc");
  const users = await usersById(actor.organizationId);
  let docs: FirebaseFirestore.QueryDocumentSnapshot[];
  let total: number;
  if (opts.q) {
    // Free-text search: newest 5,000 entries, filtered on the server (Firestore has no ILIKE).
    const needle = opts.q.toLowerCase();
    const all = (await q.limit(5000).get()).docs.filter((d) => String(d.get("summary") ?? "").toLowerCase().includes(needle) || String(d.get("action") ?? "").toLowerCase().includes(needle));
    total = all.length;
    docs = all.slice((page - 1) * pageSize, page * pageSize);
  } else {
    const [count, snap] = await Promise.all([q.count().get(), q.offset((page - 1) * pageSize).limit(pageSize).get()]);
    total = count.data().count;
    docs = snap.docs;
  }
  return {
    rows: docs.map((d) => {
      const u = d.get("actorId") ? users.get(d.get("actorId")) : undefined;
      return {
        id: d.id,
        organizationId: actor.organizationId,
        actorId: str(d.get("actorId")),
        action: d.get("action") as string,
        entityType: d.get("entityType") as string,
        entityId: str(d.get("entityId")),
        projectId: str(d.get("projectId")),
        summary: str(d.get("summary")),
        metadata: d.get("metadata") ?? null,
        ipAddress: str(d.get("ipAddress")),
        createdAt: toDateReq(d.get("createdAt")),
        actor: u ? { fullName: u.fullName, employeeCode: u.employeeCode } : null,
      };
    }),
    total,
    page,
    pageSize,
  } as Awaited<ReturnType<ServiceApi["listAuditLogs"]>>;
};

// ─────────────────────────────── Branding ───────────────────────────────

const BRANDING_KEYS = ["website", "officeAddress", "bankName", "bankAccountName", "bankAccountNo", "bankIfsc", "bankBranch", "signatoryName", "signatoryDesignation", "signatureDataUrl", "stampDataUrl", "documentFooter"] as const;
const BRAND_IMAGE_FIELDS = [
  { kind: "signature", field: "signatureDataUrl", refField: "signatureRef" },
  { kind: "stamp", field: "stampDataUrl", refField: "stampRef" },
] as const;

export const getBranding: BrandingApi["getBranding"] = async (organizationId) => {
  const s = (await settingsRef(organizationId).get()).data() ?? {};
  const out: Record<string, string | null> = Object.fromEntries(BRANDING_KEYS.map((k) => [k, str(s[k])]));
  // Signature / stamp are Cloud Storage objects: forms get a cacheable URL; PDFs resolve the bytes (pdf-kit).
  for (const f of BRAND_IMAGE_FIELDS) {
    const ref = brandRefOf(s[f.refField]);
    if (ref) out[f.field] = brandUrl(f.kind, ref);
  }
  return out as Awaited<ReturnType<BrandingApi["getBranding"]>>;
};

export const updateBranding: BrandingApi["updateBranding"] = async (actor, input) => {
  if (!can(actor, "settings.company")) throw new ForbiddenError();
  const original = (input ?? {}) as Record<string, unknown>;
  const raw = { ...original };
  const echoed = new Set<string>();
  for (const f of BRAND_IMAGE_FIELDS) {
    if (isBrandUrl(raw[f.field])) {
      echoed.add(f.field);
      raw[f.field] = null;
    }
  }
  const data = parseInput(brandingSchema, raw);
  const changes: Record<string, unknown> = {};
  for (const f of BRAND_IMAGE_FIELDS) {
    const c = await brandChange(actor.organizationId, f.kind, echoed.has(f.field) ? original[f.field] : data[f.field]);
    if (!c.keep) Object.assign(changes, { [f.refField]: c.ref, [f.field]: null });
    delete (data as Record<string, unknown>)[f.field];
  }
  await adminDb().runTransaction(async (tx) => {
    tx.set(settingsRef(actor.organizationId), { ...data, ...changes, updatedAt: nowTs() }, { merge: true });
    const filled = [...Object.entries(data).filter(([, v]) => v).map(([k]) => k), ...BRAND_IMAGE_FIELDS.filter((f) => (f.refField in changes ? changes[f.refField] : echoed.has(f.field))).map((f) => f.field)];
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "settings.branding_updated", entityType: "settings", summary: "Updated letterhead & document settings", metadata: { filled } });
  });
};

// ─────────────────────────────── Commercial ───────────────────────────────

/** Firestore equivalent of commercial/core.getCommercialSettings (defaults identical). */
export async function commercialSettingsFs(orgId: string): Promise<CommercialSettings> {
  const s = (await settingsRef(orgId).get()).data() ?? {};
  return {
    gstin: str(s.gstin),
    pan: str(s.pan),
    stateCode: str(s.stateCode),
    enforceSegregation: s.enforceSegregation ?? true,
    allowReceiptOnUnapprovedPo: s.allowReceiptOnUnapprovedPo ?? false,
    billMatchMode: s.billMatchMode === "TWO_WAY" ? "TWO_WAY" : "THREE_WAY",
    receiptTolerancePct: Number(dec.pct(s.receiptTolerancePct ?? 0)).toFixed(2),
    rateTolerancePct: Number(dec.pct(s.rateTolerancePct ?? 0)).toFixed(2),
    poTerms: str(s.poTerms),
    advanceDocument: s.advanceDocument === "TAX_INVOICE" ? "TAX_INVOICE" : "PROFORMA",
  };
}

export const getCommercialAdmin: CommercialApi["getCommercialAdmin"] = async (actor) => {
  requirePermission(actor, "settings.commercial");
  const [settings, raw] = await Promise.all([commercialSettingsFs(actor.organizationId), settingsRef(actor.organizationId).get()]);
  const series = (raw.get("series") ?? {}) as Record<string, { prefix?: string; width?: number; includeFiscalYear?: boolean }>;
  const limits = (raw.get("approvalLimits") ?? {}) as Record<string, number>;
  return {
    settings,
    series: DOC_TYPE_KEYS.map((t) => ({ docType: t, label: DOC_TYPES[t].label, prefix: series[t]?.prefix ?? DOC_TYPES[t].prefix, width: series[t]?.width ?? 4, includeFiscalYear: series[t]?.includeFiscalYear ?? true })),
    limits: Object.entries(limits).map(([k, v]) => {
      const [roleKey, docType] = k.split("__") as [RoleKey, string];
      return { roleKey, docType, maxAmount: dec.money(v) };
    }),
    roles: EDITABLE_ROLE_KEYS.map((k) => ({ key: k, label: ROLE_LABELS[k] })),
    approvalDocTypes: (["PR", "PO", "SB", "PAY", "CPO", "SO", "RAB", "INV"] as DocType[]).map((t) => ({ key: t, label: DOC_TYPES[t].label })),
  } as Awaited<ReturnType<CommercialApi["getCommercialAdmin"]>>;
};

export const updateCommercialSettings: CommercialApi["updateCommercialSettings"] = async (actor, input) => {
  requirePermission(actor, "settings.commercial");
  const data = parseInput(settingsSchema, input);
  const resolved = { ...data, stateCode: data.stateCode ?? (data.gstin ? data.gstin.slice(0, 2) : null), pan: data.pan ?? (data.gstin ? data.gstin.slice(2, 12) : null) };
  await adminDb().runTransaction(async (tx) => {
    tx.set(settingsRef(actor.organizationId), { ...resolved, receiptTolerancePct: enc.pct(resolved.receiptTolerancePct), rateTolerancePct: enc.pct(resolved.rateTolerancePct), updatedAt: nowTs() }, { merge: true });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "settings.commercial_updated", entityType: "settings", summary: "Updated commercial settings", metadata: resolved });
  });
};

export const updateSeries: CommercialApi["updateSeries"] = async (actor, input) => {
  requirePermission(actor, "settings.commercial");
  const data = parseInput(seriesSchema, input);
  const series = ((await settingsRef(actor.organizationId).get()).get("series") ?? {}) as Record<string, { prefix?: string }>;
  const prefixOf = (t: DocType) => series[t]?.prefix ?? DOC_TYPES[t].prefix;
  if (DOC_TYPE_KEYS.some((t) => t !== data.docType && prefixOf(t) === data.prefix)) throw new ValidationError("Another document type already uses this prefix.", { prefix: "Prefix already in use." });
  await adminDb().runTransaction(async (tx) => {
    tx.set(settingsRef(actor.organizationId), { series: { [data.docType]: { prefix: data.prefix, width: data.width, includeFiscalYear: data.includeFiscalYear } }, updatedAt: nowTs() }, { merge: true });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "settings.series_updated", entityType: "settings", summary: `Numbering for ${DOC_TYPES[data.docType].label}: ${data.prefix}${data.includeFiscalYear ? "/FY" : ""}/${"0".repeat(data.width)}` });
  });
};

export const setApprovalLimit: CommercialApi["setApprovalLimit"] = async (actor, input) => {
  requirePermission(actor, "settings.commercial");
  const data = parseInput(limitSchema, input);
  const roleKey = data.roleKey as (typeof EDITABLE_ROLE_KEYS)[number];
  const field = `approvalLimits.${roleKey}__${data.docType}`;
  await adminDb().runTransaction(async (tx) => {
    // Field paths need the doc to exist for update(); set(merge) first.
    tx.set(settingsRef(actor.organizationId), { updatedAt: nowTs() }, { merge: true });
    tx.update(settingsRef(actor.organizationId), { [field]: data.maxAmount === "" ? FieldValue.delete() : enc.money(data.maxAmount) });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "settings.approval_limit", entityType: "settings", summary: `${ROLE_LABELS[roleKey]} approval limit for ${DOC_TYPES[data.docType].label}: ${data.maxAmount === "" ? "no limit" : `₹${data.maxAmount}`}` });
  });
};

/** Audit timeline of one record (Firestore version of documents/activity.entityActivity, without evidence rows). Caller checks access. */
export async function auditTimeline(orgId: string, entityType: string, entityId: string, take = 100): Promise<{ id: string; at: string; actor: string; action: string; summary: string }[]> {
  const [snap, users] = await Promise.all([col(orgId, COL.auditLog).where("entityType", "==", entityType).where("entityId", "==", entityId).orderBy("createdAt", "desc").limit(take).get(), usersById(orgId)]);
  return snap.docs.map((d) => ({ id: d.id, at: toDateReq(d.get("createdAt")).toISOString(), actor: users.get(d.get("actorId"))?.fullName ?? "System", action: d.get("action") as string, summary: (d.get("summary") as string | null) ?? (d.get("action") as string) }));
}
