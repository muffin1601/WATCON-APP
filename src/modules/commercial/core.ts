import "server-only";
import type Decimal from "decimal.js";
import { ForbiddenError, ValidationError, zodFieldErrors } from "@/lib/errors";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";

/** Shared building blocks for every commercial module (procurement, stores, billing, accounts). */

export function requirePermission(actor: Actor, permission: PermissionKey, message?: string) {
  if (!can(actor, permission)) throw new ForbiddenError(message);
}

type SafeParser<T> = { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } };

export function parseInput<T>(schema: SafeParser<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(r.error.issues));
  return r.data;
}

// ─────────────────────────── Settings ───────────────────────────

export type CommercialSettings = {
  gstin: string | null;
  pan: string | null;
  stateCode: string | null;
  enforceSegregation: boolean;
  allowReceiptOnUnapprovedPo: boolean;
  billMatchMode: "TWO_WAY" | "THREE_WAY";
  receiptTolerancePct: string;
  rateTolerancePct: string;
  poTerms: string | null;
  /** PROFORMA (advance request, not a tax invoice) or TAX_INVOICE for advance milestones. */
  advanceDocument: "PROFORMA" | "TAX_INVOICE";
};

/** Company-wide commercial settings (settings/org document). Lazy import: settings.fs itself imports this file. */
export async function getCommercialSettings(organizationId: string): Promise<CommercialSettings> {
  return (await import("@/modules/settings/settings.fs")).commercialSettingsFs(organizationId);
}

// ─────────────────────────── Approvals ───────────────────────────

/**
 * Separation of duties: true when the actor is one of the given people (creator / submitter /
 * uploader) and segregation is enforced. Super Admins are exempt and may act on their own documents.
 */
export function segregationBlocks(actor: Pick<Actor, "id" | "role">, enforceSegregation: boolean, ...personIds: (string | null | undefined)[]): boolean {
  if (!enforceSegregation || actor.role === "SUPER_ADMIN") return false;
  return personIds.some((id) => !!id && id === actor.id);
}

// ─────────────── Simplified workflow policy (2026-11-27, owner instruction) ───────────────
//
// Daily documents (quotation, SO, client PO, requisition, rate-enquiry award, PO, receipt,
// supplier bill, running bill, invoice) are FINALIZED IN ONE STEP by any user who holds the
// document's create / manage permission — no second approver, no separation of duties and no
// amount limit. Role permissions and project scopes still apply on the server.
//
// UPDATED 2026-11-28 (owner): only the SALES ORDER is reserved for the Super Admin (amendments,
// close, cancel of a confirmed order) — everything else hangs off the SO. Amend / cancel / reverse
// of other finalized documents (PO, client PO, receipt, supplier bill, running bill, invoice,
// payment, credit / debit note) is done directly by users holding that document's approve /
// cancel / reverse permission (all Admins). Users without it may raise a "Request change".

export const isSuperAdmin = (actor: Pick<Actor, "role">) => actor.role === "SUPER_ADMIN";

/** Guard for amend / cancel / reverse of a finalized document. */
export function requireSuperAdmin(actor: Pick<Actor, "role">, what: string) {
  if (!isSuperAdmin(actor)) throw new ForbiddenError(`Only the Super Admin can ${what}. Use "Request change" to ask for it.`);
}

/** Any one of the given permissions (e.g. the old approver permission OR the document's create permission). */
export function requireAnyPermission(actor: Actor, permissions: PermissionKey[], message?: string) {
  if (!permissions.some((p) => can(actor, p))) throw new ForbiddenError(message);
}

/** Whether an approve button should be shown (UI hint; the server re-checks with assertCanApprove). */
export function approvalHint(actor: Actor, permission: PermissionKey, doc: { createdById?: string | null; submittedById?: string | null }, enforceSegregation: boolean) {
  if (!can(actor, permission)) return { canApprove: false, reason: null as string | null };
  if (segregationBlocks(actor, enforceSegregation, doc.createdById, doc.submittedById)) return { canApprove: false, reason: "You created or submitted this document; another approver must approve it." };
  return { canApprove: true, reason: null };
}

// ─────────────────────────── Status transitions ───────────────────────────

export function assertStatus(current: string, allowed: readonly string[], message: string) {
  if (!allowed.includes(current)) throw new ValidationError(message);
}

/** Decimal → fixed string helpers used by every repository. */
export const dec2 = (d: Decimal | null | undefined) => (d ? d.toFixed(2) : "0.00");
export const dec3 = (d: Decimal | null | undefined) => (d ? d.toFixed(3).replace(/\.?0+$/, "") || "0" : "0");
export const dec4 = (d: Decimal | null | undefined) => (d ? d.toFixed(4).replace(/\.?0+$/, "") || "0" : "0");
export const decOpt2 = (d: Decimal | null | undefined) => (d ? d.toFixed(2) : null);
