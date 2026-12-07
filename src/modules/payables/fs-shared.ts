import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { ForbiddenError } from "@/lib/errors";
import { dec, enc } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { ref, toDate, toDateReq } from "@/lib/firebase/store";
import { addMoney, cmpMoney, formatINR, subMoney } from "@/lib/money";
import type { Actor } from "@/lib/permissions/definitions";
import { assertProjectUsableFs } from "@/modules/commercial/core.fs";
import { segregationBlocks } from "@/modules/commercial/core";
import { commercialSettingsFs } from "@/modules/settings/settings.fs";

/** Shared Firestore helpers of the payables module (supplier bills, notes, payments). */

export type D = DocumentData & { id: string };
export const withId = (s: FirebaseFirestore.DocumentSnapshot): D => ({ ...s.data()!, id: s.id });

export const m2 = (v: unknown) => dec.money(v ?? 0);
export const q3 = (v: unknown) => dec.qty(v ?? 0);
export const r4 = (v: unknown) => dec.rate(v ?? 0);
export const p2 = (v: unknown) => Number(dec.pct(v ?? 0)).toFixed(2);
export const day = (v: unknown): Date | null => toDate(v);
export const dayReq = (v: unknown): Date => toDateReq(v);
export const iso = (v: unknown): string | null => toDate(v)?.toISOString() ?? null;

export const BILL_OPEN = ["APPROVED", "PARTIALLY_PAID"] as const;
export const isBillOpen = (status: unknown) => (BILL_OPEN as readonly string[]).includes(String(status));

/** net payable − paid − adjusted (decimal string). */
export const billOutstanding = (b: DocumentData) => subMoney(m2(b.netPayable), addMoney(m2(b.paidAmount), m2(b.adjustedAmount)));

/**
 * New paid / adjusted totals + derived status of a supplier bill after `delta` (decimal strings, may be
 * negative). Returned in stored form, ready for `tx.update`.
 */
export function billSettlement(b: DocumentData, delta: { paid?: string; adjusted?: string }) {
  const paid = addMoney(m2(b.paidAmount), delta.paid ?? "0");
  const adjusted = addMoney(m2(b.adjustedAmount), delta.adjusted ?? "0");
  const settled = addMoney(paid, adjusted);
  const net = m2(b.netPayable);
  const status = cmpMoney(settled, "0") <= 0 ? "APPROVED" : cmpMoney(settled, net) >= 0 ? "PAID" : "PARTIALLY_PAID";
  return { paidAmount: enc.money(paid), adjustedAmount: enc.money(adjusted), status };
}

/** Advance still held on a payment: received (+TDS) − allocated − refunded. */
export const unallocatedOf = (p: DocumentData) => subMoney(subMoney(addMoney(m2(p.amount), m2(p.tdsAmount)), m2(p.allocatedAmount)), m2(p.refundedAmount));

/** Project ids with a stored read model reference (for "has the actor access" checks on denormalised docs). */
export const orgRef = (orgId: string, col: (typeof COL)[keyof typeof COL], id: string) => ref(orgId, col, id);

/** Role approval ceiling (paise) for a document type from settings; null = no limit set. */
export async function approvalLimit(tx: Transaction | null, orgId: string, role: string, docType: string): Promise<number | null> {
  const s = tx ? await tx.get(ref(orgId, COL.settings, "org")) : await ref(orgId, COL.settings, "org").get();
  const v = s.get(`approvalLimits.${role}__${docType}`);
  return typeof v === "number" ? v : null;
}

/** Firestore `assertCanApprove`: segregation of duties + role ceiling (the permission itself is checked by the caller). */
export async function assertCanApproveFs(actor: Actor, opts: { docType: string; amount?: string | null; createdById?: string | null; what: string }) {
  const settings = await commercialSettingsFs(actor.organizationId);
  if (segregationBlocks(actor, settings.enforceSegregation, opts.createdById)) {
    throw new ForbiddenError(`Separation of duties: you cannot approve ${opts.what} that you created or submitted. Ask another approver.`);
  }
  if (actor.role !== "SUPER_ADMIN" && opts.amount) {
    const limit = await approvalLimit(null, actor.organizationId, actor.role, opts.docType);
    if (limit !== null && cmpMoney(opts.amount, dec.money(limit)) > 0) {
      throw new ForbiddenError(`This ${opts.what} (${formatINR(opts.amount)}) exceeds your approval limit of ${formatINR(dec.money(limit))}.`);
    }
  }
}

export { assertProjectUsableFs };
