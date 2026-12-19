import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import Decimal from "decimal.js";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { usersById } from "@/lib/firebase/masters";
import { dec, enc } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { col, ref, str, toDate, toDateReq } from "@/lib/firebase/store";
import { addQty } from "@/lib/money";
import type { Actor } from "@/lib/permissions/definitions";
import { partiesById, type PartyView } from "@/modules/commercial/core.fs";

/**
 * Firestore helpers shared by the sales services (quotation / client PO / sales order).
 * Documents store scaled integers (core.fs contract); these converters rebuild the exact
 * row shapes (Decimal, Date) that the pages
 * that read raw rows keep working unchanged.
 *
 * Milestone `percent` (up to 4 decimals) is stored at the RATE scale (×10⁴); everything else
 * follows the contract: money ×100, qty ×1000, rate ×10⁴, pct ×100.
 */

export type D = DocumentData & { id: string };
const Dec = Decimal;
export const decM = (v: unknown) => new Dec(dec.money(v ?? 0));
export const decQ = (v: unknown) => new Dec(dec.qty(v ?? 0));
export const decR = (v: unknown) => new Dec(dec.rate(v ?? 0));
export const decP = (v: unknown) => new Dec(dec.pct(v ?? 0));
export const decOptM = (v: unknown) => (v === null || v === undefined ? null : decM(v));
export const decOptP = (v: unknown) => (v === null || v === undefined ? null : decP(v));
export const decOptR = (v: unknown) => (v === null || v === undefined ? null : decR(v));
export const optDay = (v: unknown) => toDate(v);
/** Date → "YYYY-MM-DD" | null */
export const dayOf = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

export const encMoney = (v: string | null | undefined) => enc.money(v ?? "0");
export const encOptMoney = (v: string | null | undefined) => (v === null || v === undefined ? null : enc.money(v));
export const encOptPct = (v: string | null | undefined) => (v === null || v === undefined ? null : enc.pct(v));
export const encOptRate = (v: string | null | undefined) => (v === null || v === undefined ? null : enc.rate(v));

/** shared.loadClient (cached party master). */
export async function loadClientFs(actor: Actor, partyId: string): Promise<PartyView> {
  const party = (await partiesById(actor.organizationId)).get(partyId);
  if (!party || !party.isClient) throw new ValidationError("Choose a client.", { partyId: "Not a client." });
  if (party.status !== "ACTIVE") throw new ValidationError("This client is inactive.", { partyId: "Inactive client." });
  return party;
}

/** party select used by the sales getters. */
export const partySelect = (p: PartyView | undefined) =>
  p ? { id: p.id, code: p.code, name: p.name, legalName: p.legalName, gstin: p.gstin, stateCode: p.stateCode, address: p.address, city: p.city, pincode: null as string | null, phone: p.phone, email: p.email, whatsappNumber: p.whatsappNumber, contactPerson: null as string | null, paymentTermsDays: p.paymentTermsDays } : { id: "", code: "", name: "—", legalName: null, gstin: null, stateCode: null, address: null, city: null, pincode: null, phone: null, email: null, whatsappNumber: null, contactPerson: null, paymentTermsDays: null };

/** {id, fullName} | null for a user id. */
export async function userRefs(orgId: string) {
  const users = await usersById(orgId);
  return (id: unknown) => {
    const u = typeof id === "string" ? users.get(id) : undefined;
    return u ? { id: u.id, fullName: u.fullName } : null;
  };
}

/** Payment milestone (quotation / SO) doc → PaymentMilestone row. */
export function milestoneRow(m: DocumentData, owner: { quotationId?: string | null; soId?: string | null; organizationId: string }) {
  return {
    id: m.id as string,
    organizationId: owner.organizationId,
    quotationId: owner.quotationId ?? null,
    soId: owner.soId ?? null,
    sortOrder: m.sortOrder ?? 0,
    label: m.label as string,
    basis: (m.basis as string) ?? "PERCENT",
    percent: decOptR(m.percent),
    amount: decM(m.amount),
    trigger: (m.trigger as string) ?? "CUSTOM",
    /** How running bills claim this term: PER_ITEM (default) or TOTAL. */
    scope: m.scope === "TOTAL" ? ("TOTAL" as const) : ("PER_ITEM" as const),
    dueDate: toDate(m.dueDate),
    days: typeof m.days === "number" ? m.days : null,
    note: str(m.note),
    achievedAt: toDate(m.achievedAt),
    achievedById: str(m.achievedById),
  };
}

/** Computed milestone rows (strings) → stored docs. */
export function milestoneDocs(rows: { label: string; basis: string; percent: string | null; amount: string; trigger: string; dueDate?: string | null; days?: number | null; note?: string | null; scope?: string | null }[], newIdFn: () => string, keep: DocumentData[] = []) {
  return rows.map((m, i) => ({ id: keep[i]?.id ?? newIdFn(), sortOrder: i, label: m.label, basis: m.basis, scope: m.scope === "TOTAL" ? "TOTAL" : "PER_ITEM", percent: m.percent === null ? null : enc.rate(m.percent), amount: enc.money(m.amount), trigger: m.trigger, dueDate: m.dueDate ?? null, days: m.days ?? null, note: m.note ?? null, achievedAt: null, achievedById: null }));
}

// ─────────────────────────── Client PO ceilings ───────────────────────────

/**
 * client-po.soQtyByLine: quantity of each contract line already drawn into sales orders (all but
 * cancelled). Inside a transaction the orders are read (locked), so two orders cannot both take
 * the last contract quantity.
 */
export async function soQtyByLineFs(tx: Transaction | null, orgId: string, clientPoId: string, excludeSoId?: string): Promise<Map<string, string>> {
  const q = col(orgId, COL.salesOrders).where("clientPoId", "==", clientPoId);
  const snap = tx ? await tx.get(q) : await q.get();
  const m = new Map<string, string>();
  for (const so of snap.docs) {
    if (so.id === excludeSoId || so.get("status") === "CANCELLED") continue;
    for (const l of (so.get("lines") ?? []) as DocumentData[]) if (l.clientPoLineId) m.set(l.clientPoLineId, addQty(m.get(l.clientPoLineId) ?? "0", dec.qty(l.quantity)));
  }
  return m;
}

/** Reads (and in a transaction locks) the client PO. */
export async function readClientPo(tx: Transaction | null, orgId: string, id: string): Promise<D | null> {
  const s = tx ? await tx.get(ref(orgId, COL.clientPos, id)) : await ref(orgId, COL.clientPos, id).get();
  return s.exists ? { ...s.data()!, id: s.id } : null;
}

export function notFound(what: string): never {
  throw new NotFoundError(what);
}

export const createdAtOf = (d: DocumentData) => toDateReq(d.createdAt);
