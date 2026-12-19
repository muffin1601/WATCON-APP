import "server-only";
import type { DocumentData, DocumentReference, Query, Transaction } from "firebase-admin/firestore";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { dec, enc } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, claimUnique, col, newId, nowTs, ref } from "@/lib/firebase/store";
import { addMoney, addQty, cmpMoney, cmpQty, divRound, fmtMoney, money, pctOf, qtyTimesRate, subMoney, subQty } from "@/lib/money";
import { parseInput, requirePermission } from "@/modules/commercial/core";
import { bump, partiesById, pmRef, readPm, pmReceivedAtSite, pmReturned, requiredScopeFilter, DRIVING_SO, lineBrandIds } from "@/modules/commercial/core.fs";
import { registeredSnapshot, snapshotFrom } from "@/modules/parties/addresses";
import { startOfToday } from "@/modules/tasks/rules";
import { computeRaSettlement, readSettlementDocs } from "./ra-settlement.fs";
import { RA_CERTIFIED, netRate } from "./shared";
import type { Api } from "./so-running-bill.types";
import { shortageCredit, soRunningBillSchema, totalPayable } from "./so-running-bill.shared";
import type { SoLinePosition } from "./so-running-bill.types";
import { ADVANCE_TRIGGERS, termClaims, termLineText, type BillingMethod, type TermClaim, type TermSo } from "./billing-terms";

/**
 * Cumulative sales-order running bills on Firestore (same rules as so-running-bill.pg.ts).
 *
 * Delivered material per SO line is `salesOrders/{so}.lines[].deliveredQty`, maintained by Batch 3's delivery refresh
 * (dispatched challan lines − returned / written off / damaged + direct-to-site receipts + client deliveries, traced
 * challan lines first, then oldest order) — the exact basis the PostgreSQL ledger query implements. Already-billed
 * quantity comes from the live running bills (certified qty once certified, else claimed). Bill numbering per order is
 * serialised by the order document (`raSeq`, read + written in the same transaction) and guarded by a unique key.
 */

export type Rd = Transaction | null;
type D = DocumentData & { id: string };
const Z = "0";
const max0q = (v: string) => (cmpQty(v, Z) > 0 ? v : Z);
const max0m = (v: string) => (cmpMoney(v, Z) > 0 ? v : "0.00");
const minq = (a: string, b: string) => (cmpQty(a, b) < 0 ? a : b);
const q3 = (v: unknown) => dec.qty(v ?? 0);
const m2 = (v: unknown) => dec.money(v ?? 0);
const p2 = (v: unknown) => Number(dec.pct(v ?? 0)).toFixed(2);
const certified = (s: unknown) => (RA_CERTIFIED as readonly string[]).includes(String(s));

export const getQ = (tx: Rd, q: Query) => (tx ? tx.get(q) : q.get());
export const getD = (tx: Rd, r: DocumentReference) => (tx ? tx.get(r) : r.get());
export const docs = (s: FirebaseFirestore.QuerySnapshot): D[] => s.docs.map((d) => ({ ...d.data(), id: d.id }));

/** Every running bill of an order (all statuses). */
export async function readSoBills(tx: Rd, orgId: string, soId: string): Promise<D[]> {
  return docs(await getQ(tx, col(orgId, COL.raBills).where("soId", "==", soId)));
}

/** Quantity of each client-PO line committed to billing (running bills of the PO and of its sales orders). */
export async function cpoLineBilledFs(tx: Rd, orgId: string, clientPoId: string, excludeBillId?: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const bump_ = (k: string, q: string) => out.set(k, addQty(out.get(k) ?? Z, q));
  const qty = (b: D, l: DocumentData) => (certified(b.status) ? q3(l.certifiedQty) : q3(l.claimedQty));
  const [own, sos] = await Promise.all([docs(await getQ(tx, col(orgId, COL.raBills).where("clientPoId", "==", clientPoId))), docs(await getQ(tx, col(orgId, COL.salesOrders).where("clientPoId", "==", clientPoId)))]);
  for (const b of own) if (b.status !== "CANCELLED" && b.id !== excludeBillId) for (const l of (b.lines ?? []) as DocumentData[]) if (l.clientPoLineId) bump_(l.clientPoLineId, qty(b, l));
  for (const so of sos) {
    const cpoLineOf = new Map(((so.lines ?? []) as DocumentData[]).map((l) => [l.id as string, (l.clientPoLineId ?? null) as string | null]));
    for (const b of await readSoBills(tx, orgId, so.id)) {
      if (b.status === "CANCELLED" || b.id === excludeBillId) continue;
      for (const l of (b.lines ?? []) as DocumentData[]) {
        const c = l.soLineId ? cpoLineOf.get(l.soLineId) : null;
        if (c) bump_(c, qty(b, l));
      }
    }
  }
  return out;
}

/** SoLinePosition[] for an order (pure over the order doc + its bills). */
async function positions(tx: Rd, orgId: string, so: D, bills: D[], excludeBillId?: string) {
  const billed = new Map<string, string>();
  for (const b of bills) {
    if (b.status === "CANCELLED" || b.id === excludeBillId) continue;
    for (const l of (b.lines ?? []) as DocumentData[]) if (l.soLineId) billed.set(l.soLineId, addQty(billed.get(l.soLineId) ?? Z, certified(b.status) ? q3(l.certifiedQty) : q3(l.claimedQty)));
  }
  const cpoLeft = new Map<string, string>();
  if (so.clientPoId) {
    const cpo = await getD(tx, ref(orgId, COL.clientPos, so.clientPoId));
    const used = await cpoLineBilledFs(tx, orgId, so.clientPoId, excludeBillId);
    for (const c of ((cpo.get("lines") ?? []) as DocumentData[])) cpoLeft.set(c.id, max0q(subQty(q3(c.quantity), used.get(c.id) ?? Z)));
  }
  const lines: SoLinePosition[] = ([...((so.lines ?? []) as DocumentData[])] as DocumentData[])
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) => {
      const contract = q3(l.quantity);
      const b = billed.get(l.id) ?? Z;
      const d = l.kind === "MATERIAL" ? q3(l.deliveredQty) : contract;
      let billable = max0q(subQty(minq(d, contract), b));
      if (l.clientPoLineId && cpoLeft.has(l.clientPoLineId)) billable = minq(billable, cpoLeft.get(l.clientPoLineId)!);
      // Bills carry only the first line of the order line (the item name), not its full specs.
      return { soLineId: l.id, lineNo: l.lineNo, kind: l.kind, description: String(l.description ?? "").split("\n")[0]!.trim(), unit: l.unit, hsnSac: l.hsnSac ?? null, contractQty: contract, delivered: d, billed: b, billable, rate: netRate(dec.rate(l.rate ?? 0), p2(l.discountPct)), gstRate: p2(l.gstRate) };
    });
  return lines;
}

async function readSo(tx: Rd, orgId: string, soId: string): Promise<D> {
  const s = await getD(tx, ref(orgId, COL.salesOrders, soId));
  if (!s.exists) throw new NotFoundError("Sales order");
  return { ...s.data()!, id: s.id };
}

/** Billing method of a stored order (older orders bill by delivery). */
export const methodOf = (so: DocumentData): BillingMethod => (so.billingMethod === "TERMS" ? "TERMS" : "DELIVERY");

/** Stored order → the payment-term engine's input. */
function termSoOf(so: D): TermSo {
  return {
    total: m2(so.total),
    lines: ((so.lines ?? []) as DocumentData[]).map((l) => ({ id: l.id as string, lineNo: l.lineNo as number, kind: l.kind as string, description: String(l.description ?? "").split("\n")[0]!.trim(), taxable: m2(l.taxable), quantity: q3(l.quantity), deliveredQty: q3(l.deliveredQty), gstRate: p2(l.gstRate) })),
    milestones: [...((so.milestones ?? []) as DocumentData[])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)).map((m) => ({ id: m.id as string, label: m.label as string, basis: m.basis as string, percent: m.percent === null || m.percent === undefined ? null : dec.rate(m.percent), amount: m2(m.amount), trigger: m.trigger as string, scope: m.scope === "TOTAL" ? "TOTAL" : "PER_ITEM", achieved: !!m.achievedAt, dueDate: (m.dueDate ?? null) as string | null })),
  };
}

const lineAmount = (b: D, l: DocumentData) => (certified(b.status) && l.certifiedAmount !== null && l.certifiedAmount !== undefined ? m2(l.certifiedAmount) : m2(l.claimedAmount));

/**
 * Payment-term instalments the order can claim on this bill. Payment-terms billing: every term as it falls due
 * (all of what is left on a final bill). Delivery billing: only advance-type terms, and only before any delivered
 * material has been billed (the advance bill) — later bills recover that advance instead.
 */
export function soTermClaims(so: D, bills: D[], opts: { excludeBillId?: string; final?: boolean }): TermClaim[] {
  const live = bills.filter((b) => b.status !== "CANCELLED" && b.id !== opts.excludeBillId);
  const claimed = new Map<string, string>();
  for (const b of live) for (const l of (b.lines ?? []) as DocumentData[]) if (l.termKey) claimed.set(l.termKey, addMoney(claimed.get(l.termKey) ?? "0.00", lineAmount(b, l)));
  const today = startOfToday().toISOString().slice(0, 10);
  if (methodOf(so) === "TERMS") return termClaims(termSoOf(so), claimed, { today, final: opts.final });
  const deliveryBilled = live.some((b) => ((b.lines ?? []) as DocumentData[]).some((l) => l.soLineId && (l.claimedQty ?? 0) > 0));
  if (deliveryBilled) return [];
  return termClaims(termSoOf(so), claimed, { today, only: (m) => ADVANCE_TRIGGERS.includes(m.trigger) });
}

/** Billing position of every SO line (Firestore). `tx` null = plain read. */
export async function soBillingPositionFs(tx: Rd, orgId: string, soId: string, opts: { excludeRaBillId?: string } = {}) {
  const so = await readSo(tx, orgId, soId);
  const bills = await readSoBills(tx, orgId, soId);
  return { so, lines: await positions(tx, orgId, so, bills, opts.excludeRaBillId) };
}

/**
 * Material physically received at the project site per SO line (information only): site receipts (+ challan receipts)
 * net of returns, plus client deliveries, shared traced-first then oldest order first, capped at each line's quantity.
 */
export async function soSiteReceivedByLineFs(tx: Rd, orgId: string, soId: string): Promise<Map<string, string>> {
  const so = await readSo(tx, orgId, soId);
  const out = new Map<string, string>();
  const sos = docs(await getQ(tx, col(orgId, COL.salesOrders).where("projectId", "==", so.projectId).where("status", "in", [...DRIVING_SO]))).sort((a, b) => (a.createdAt?.toMillis?.() ?? 0) - (b.createdAt?.toMillis?.() ?? 0) || String(a.number).localeCompare(String(b.number)));
  // Every brand allowed on this order's material lines (any of them received at site counts for the line).
  const ibs = [...new Set(((so.lines ?? []) as DocumentData[]).filter((l) => l.kind === "MATERIAL" && l.itemBrandId).flatMap((l) => lineBrandIds(l)))];
  if (!ibs.length) return out;
  const got = new Map<string, number>();
  const pms = await Promise.all(ibs.map((ib) => getD(tx, pmRef(orgId, so.projectId, ib))));
  ibs.forEach((ib, i) => {
    const pm = readPm(pms[i]!.data());
    let left = Math.max(0, pmReceivedAtSite(pm) + pm.offsiteClientDelivery - pmReturned(pm));
    const lines = sos.flatMap((s) => ((s.lines ?? []) as DocumentData[]).filter((l) => l.kind === "MATERIAL" && l.itemBrandId && lineBrandIds(l).includes(ib)).map((l) => ({ id: l.id as string, qty: (l.quantity ?? 0) as number })));
    for (const l of lines) {
      const t = Math.min(left, Math.max(0, pm.traced[l.id] ?? 0), Math.max(0, l.qty - (got.get(l.id) ?? 0)));
      got.set(l.id, (got.get(l.id) ?? 0) + t);
      left -= t;
    }
    for (const l of lines) {
      const t = Math.min(left, Math.max(0, l.qty - (got.get(l.id) ?? 0)));
      got.set(l.id, (got.get(l.id) ?? 0) + t);
      left -= t;
    }
    for (const l of lines) out.set(l.id, dec.qty(got.get(l.id) ?? 0));
  });
  return out;
}

export type SoStatementFs = Awaited<ReturnType<typeof soStatementFs>>;

/**
 * Advance still to recover on an order: receipts marked as an ADVANCE (tied to this order, plus project-level ones)
 * less what this order's other bills already recover (draft and submitted bills included, so nothing is recovered
 * twice) and less what other orders' bills took from the project-level advances.
 */
function advanceFor(so: D, receipts: D[], projectBills: D[], excludeBillId?: string) {
  const pool = (r: D) => max0m(subMoney(addMoney(m2(r.amount), m2(r.tdsAmount)), m2(r.refundedAmount)));
  const adv = receipts.filter((r) => r.isAdvance === true && r.direction === "IN" && r.status === "POSTED" && !r.refundOfId);
  const tied = new Map<string, string>();
  let untied = "0.00";
  for (const r of adv) {
    if (r.soId) tied.set(r.soId, addMoney(tied.get(r.soId) ?? "0.00", pool(r)));
    else untied = addMoney(untied, pool(r));
  }
  const rec = new Map<string, string>();
  for (const b of projectBills) if (b.soId && b.status !== "CANCELLED" && b.id !== excludeBillId) rec.set(b.soId, addMoney(rec.get(b.soId) ?? "0.00", m2(b.advanceRecovery)));
  let otherOverflow = "0.00";
  for (const [soId, r] of rec) if (soId !== so.id) otherOverflow = addMoney(otherOverflow, max0m(subMoney(r, tied.get(soId) ?? "0.00")));
  const received = addMoney(tied.get(so.id) ?? "0.00", max0m(subMoney(untied, otherOverflow)));
  return { received, available: max0m(subMoney(received, rec.get(so.id) ?? "0.00")) };
}


/** Previous bills, outstanding receivables and the advance still to recover for an order, excluding one bill. */
export async function soStatementFs(tx: Rd, orgId: string, so: D, bills: D[], excludeBillId?: string) {
  const prev = bills.filter((b) => b.status !== "CANCELLED" && b.id !== excludeBillId).sort((a, b) => a.raNumber - b.raNumber);
  const previousValue = addMoney(Z, ...prev.map((p) => (certified(p.status) ? m2(p.certifiedAmount) : m2(p.claimedAmount))));
  const previousBilled = addMoney(Z, ...prev.map((p) => m2(p.netPayable)));
  const settlementDocs = await readSettlementDocs(tx, orgId, so.projectId);
  const settlement = computeRaSettlement(settlementDocs);
  const projectBills = docs(await getQ(tx, col(orgId, COL.raBills).where("projectId", "==", so.projectId)));
  // Advance to recover. Payment-terms billing: none (the terms add up to the order value). Delivery billing with an
  // advance BILL: what that bill claimed (before GST) less what later bills recovered. Otherwise: receipts marked
  // as an advance (orders billed before advance bills existed).
  const method = methodOf(so);
  const advanceBilled = addMoney(Z, ...prev.flatMap((b) => ((b.lines ?? []) as DocumentData[]).filter((l) => l.termKey && ADVANCE_TRIGGERS.includes(l.termTrigger)).map((l) => lineAmount(b, l))));
  const advanceMode: "NONE" | "BILLED" | "RECEIPTS" = method === "TERMS" ? "NONE" : cmpMoney(advanceBilled, Z) > 0 ? "BILLED" : "RECEIPTS";
  const advance =
    advanceMode === "NONE"
      ? { received: "0.00", available: "0.00" }
      : advanceMode === "BILLED"
        ? { received: advanceBilled, available: max0m(subMoney(advanceBilled, addMoney(Z, ...prev.map((p) => m2(p.advanceRecovery))))) }
        : advanceFor(so, settlementDocs.receipts, projectBills, excludeBillId);
  // Recovery % of this order's latest bill: the default for the next one. First bill: the order's advance share
  // from its payment schedule (e.g. 30% advance + 20% on drawings → 50%).
  const schedulePct = addMoney("0", ...((so.milestones ?? []) as D[]).filter((m) => ADVANCE_TRIGGERS.includes(m.trigger) && m.basis === "PERCENT").map((m) => Number(dec.rate(m.percent ?? 0)).toFixed(2)));
  const lastStored = [...prev].reverse().find((p) => p.advanceRecoveryPct !== null && p.advanceRecoveryPct !== undefined)?.advanceRecoveryPct;
  const defaultPct = lastStored !== undefined ? p2(lastStored) : cmpMoney(schedulePct, "0") > 0 ? schedulePct : null;
  const previousOutstanding = addMoney(Z, ...prev.map((p) => {
    const b = settlement.bills.get(p.id);
    return b ? max0m(subMoney(b.due, b.paid)) : m2(p.netPayable);
  }));
  const receivedToDate = addMoney(Z, ...[...settlement.bills.values()].filter((b) => b.soId === so.id).map((b) => b.paid), ...[...settlement.receipts.values()].filter((r) => r.soId === so.id).map((r) => r.free));
  // Ordinary client money settles running bills automatically (oldest first); receipts marked as an advance are
  // recovered on each bill instead (a % of the bill value), so they are never counted twice.
  return { prev, previousValue, previousBilled, previousOutstanding, receivedToDate, advanceReceived: advance.received, advanceAvailable: advance.available, advanceMode, method, lastAdvancePct: method === "TERMS" ? null : defaultPct, hasFinal: prev.some((p) => p.isFinal), settlement };
}

/**
 * Retention, advance recovery and the net amount of a bill. The advance is recovered from the delivered value on the
 * bill (`recoveryBase`; payment-term instalments are not recovered from). When the advance was BILLED with GST, the
 * recovered part also takes its GST off (`gstAdjust`): GST is then charged only on the value not already taxed on the
 * advance bill. Returns the GST after that adjustment.
 */
function deductions(o: { gross: string; gst: string; retentionPct: string; otherDeductions: string; advanceRecovery: string | null; advanceRecoveryPct?: string | null; advanceAvailable: string; advanceReceived: string; soTaxable: string; isFinal: boolean; recoveryBase?: string; recoveryGst?: string; gstAdjust?: boolean; noRecovery?: boolean }) {
  const retention = pctOf(o.gross, o.retentionPct);
  const base = o.recoveryBase ?? o.gross;
  const res = recoverAdvance({ ...o, gross: base });
  const advance = o.noRecovery || cmpMoney(base, Z) <= 0 ? "0.00" : res;
  const advanceGst = o.gstAdjust && cmpMoney(advance, Z) > 0 && cmpMoney(base, Z) > 0 ? fmtMoney(divRound(money(advance) * money(o.recoveryGst ?? "0"), money(base))) : "0.00";
  const gstNet = subMoney(o.gst, advanceGst);
  const net = subMoney(subMoney(subMoney(addMoney(o.gross, gstNet), retention), advance), o.otherDeductions);
  if (cmpMoney(net, Z) < 0) throw new ValidationError("Deductions exceed the bill value. Reduce the deductions.", { otherDeductions: "Too high." });
  return { retention, advance, advanceGst, gst: gstNet, net };
}

/** Advance recovered on a bill of value `gross` (before GST). */
function recoverAdvance(o: { gross: string; advanceRecovery: string | null; advanceRecoveryPct?: string | null; advanceAvailable: string; advanceReceived: string; soTaxable: string; isFinal: boolean }) {
  const capAvail = (v: string) => (cmpMoney(v, o.advanceAvailable) > 0 ? o.advanceAvailable : v);
  let advance: string;
  if (o.isFinal) {
    // The final bill recovers whatever advance is left.
    advance = o.advanceAvailable;
  } else if (o.advanceRecoveryPct !== null && o.advanceRecoveryPct !== undefined) {
    // % of this bill's value (before GST), never more than the advance still to recover.
    advance = capAvail(pctOf(o.gross, o.advanceRecoveryPct));
  } else if (o.advanceRecovery !== null) {
    if (cmpMoney(o.advanceRecovery, o.advanceAvailable) > 0) throw new ValidationError(`Advance recovery cannot exceed the advance still to recover (${o.advanceAvailable}).`, { advanceRecovery: `Max ${o.advanceAvailable}.` });
    advance = fmtMoney(money(o.advanceRecovery));
  } else if (cmpMoney(o.soTaxable, Z) <= 0) {
    advance = o.advanceAvailable;
  } else {
    const share = fmtMoney(divRound(money(o.advanceReceived) * money(o.gross), money(o.soTaxable)));
    advance = cmpMoney(share, o.advanceAvailable) > 0 ? o.advanceAvailable : share;
  }
  // Never recover more than the bill's own value.
  if (cmpMoney(advance, o.gross) > 0) advance = o.gross;
  return advance;
}

type Data = ReturnType<typeof soRunningBillSchema.parse>;

async function build(tx: Transaction, so: D, bills: D[], data: Data, excludeBillId?: string) {
  const orgId = so.organizationId as string;
  const pos = await positions(tx, orgId, so, bills, excludeBillId);
  const st = await soStatementFs(tx, orgId, so, bills, excludeBillId);
  if (st.hasFinal) throw new ValidationError("The final running bill for this sales order has already been raised.");
  const method = methodOf(so);
  const overrides = new Map((data.lines ?? []).map((l) => [l.soLineId, l.claimedQty]));
  for (const id of overrides.keys()) if (!pos.some((p) => p.soLineId === id)) throw new ValidationError("A line does not belong to this sales order.");
  // Payment-terms billing claims instalments only; delivered quantity is shown, never billed by quantity.
  const qtyPos = method === "TERMS" ? [] : pos;
  const lines = qtyPos.map((p, i) => {
    const def = p.kind === "MATERIAL" || data.isFinal ? p.billable : Z;
    const qty = overrides.get(p.soLineId) ?? def;
    if (cmpQty(qty, p.billable) > 0) {
      const why = p.kind === "MATERIAL" ? `delivered ${p.delivered}, contract ${p.contractQty}, already billed ${p.billed}` : `contract ${p.contractQty}, already billed ${p.billed}`;
      throw new ValidationError(`Line ${p.lineNo} (${p.description}): only ${p.billable} ${p.unit} can be billed now (${why}).`, { [`lines.${i}.claimedQty`]: `Max ${p.billable}.` });
    }
    return { soLineId: p.soLineId, contractQty: p.contractQty, prevCertifiedQty: p.billed, deliveredQty: p.delivered, rate: p.rate, gstRate: p.gstRate, claimedQty: qty, claimedAmount: qtyTimesRate(qty, p.rate) };
  });
  const current = lines.filter((l) => cmpQty(l.claimedQty, Z) > 0);
  // Payment-term instalments due now (all unless the user left some out).
  const skip = new Set(data.skipTerms ?? []);
  const terms = soTermClaims(so, bills, { excludeBillId, final: data.isFinal }).filter((t) => cmpMoney(t.claimable, Z) > 0 && !skip.has(t.key));
  const credit = data.isFinal && method === "DELIVERY" ? shortageCredit(pos) : { amount: "0.00", note: null as string | null };
  if (!current.length && !terms.length && cmpMoney(credit.amount, Z) > 0) throw new ValidationError(`Nothing is left to bill, so there is no final bill to carry the shortage credit (${credit.amount}). ${credit.note} Raise a credit note for it from Credit / debit notes.`, { lines: "Nothing to bill." });
  if (!current.length && !terms.length) throw new ValidationError(method === "TERMS" ? "Nothing new to bill: no payment term has fallen due since the last bill. Terms fall due on approval (advance), as material is delivered, or when marked reached on the order." : "Nothing new to bill: no delivered material or service quantity is left unbilled on this sales order.", { lines: "Nothing to bill." });
  const kept = lines.filter((l) => cmpQty(l.claimedQty, Z) > 0 || cmpQty(l.prevCertifiedQty, Z) > 0);
  const qtyGross = addMoney(Z, ...current.map((l) => l.claimedAmount));
  const qtyGst = addMoney(Z, ...current.map((l) => pctOf(l.claimedAmount, l.gstRate)));
  const termGross = addMoney(Z, ...terms.map((t) => t.claimable));
  const termGst = addMoney(Z, ...terms.map((t) => pctOf(t.claimable, t.gstRate)));
  const gross = addMoney(qtyGross, termGross);
  const gstGross = addMoney(qtyGst, termGst);
  // An advance claimed on this very bill is not recovered on it.
  const claimsAdvance = terms.some((t) => ADVANCE_TRIGGERS.includes(t.trigger));
  const amounts = deductions({ gross, gst: gstGross, retentionPct: data.retentionPct, otherDeductions: data.otherDeductions, advanceRecovery: data.advanceRecovery, advanceRecoveryPct: data.advanceRecoveryPct, advanceAvailable: st.advanceAvailable, advanceReceived: st.advanceReceived, soTaxable: m2(so.taxable), isFinal: data.isFinal, recoveryBase: qtyGross, recoveryGst: qtyGst, gstAdjust: st.advanceMode === "BILLED", noRecovery: st.advanceMode === "NONE" || claimsAdvance });
  return { lines: kept, terms, gross, gst: amounts.gst, amounts, st, credit, method };
}

/** A payment-term instalment as a bill line: one lot at the instalment's value (certifiable as a fraction of it). */
export const termLineDoc = (t: TermClaim, id?: string) => ({
  ...lineDoc({ soLineId: null, deliveredQty: Z, contractQty: "1", prevCertifiedQty: Z, rate: t.claimable, gstRate: t.gstRate, claimedQty: "1", claimedAmount: t.claimable }, id),
  milestoneId: t.milestoneId,
  termKey: t.key,
  termLabel: t.label,
  termTrigger: t.trigger,
  termScope: t.scope,
  termPct: t.pct,
  termBase: enc.money(t.base),
  termSoLineId: t.soLineId,
  termText: termLineText(t),
});

export const lineDoc = (l: { soLineId: string | null; clientPoLineId?: string | null; deliveredQty: string; contractQty: string; prevCertifiedQty: string; rate: string; gstRate: string; claimedQty: string; claimedAmount: string; measurementRef?: string | null; remarks?: string | null }, id?: string) => ({
  id: id ?? newId(),
  soLineId: l.soLineId,
  clientPoLineId: l.clientPoLineId ?? null,
  deliveredQty: enc.qty(l.deliveredQty),
  contractQty: enc.qty(l.contractQty),
  prevCertifiedQty: enc.qty(l.prevCertifiedQty),
  rate: enc.rate(l.rate),
  gstRate: enc.pct(l.gstRate),
  claimedQty: enc.qty(l.claimedQty),
  claimedAmount: enc.money(l.claimedAmount),
  certifiedQty: null as number | null,
  certifiedAmount: null as number | null,
  measurementRef: l.measurementRef ?? null,
  remarks: l.remarks ?? null,
});

const DAY = 86_400_000;
const plusDay = (s: string) => new Date(new Date(`${s}T00:00:00Z`).getTime() + DAY).toISOString().slice(0, 10);

export const generateSoRunningBill: Api["generateSoRunningBill"] = async (actor, input) => {
  requirePermission(actor, "rabill.manage");
  const data = parseInput(soRunningBillSchema, input);
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const result = await adminDb().runTransaction(async (tx) => {
    const soRef = ref(orgId, COL.salesOrders, data.soId);
    const soSnap = await tx.get(soRef);
    if (!soSnap.exists || !visible(soSnap.get("projectId"))) throw new NotFoundError("Sales order");
    const so: D = { ...soSnap.data()!, id: soSnap.id };
    if (!(DRIVING_SO as readonly string[]).includes(so.status)) throw new ValidationError("Running bills can only be raised on an approved sales order.");
    if (so.clientPoId) {
      const legacy = docs(await tx.get(col(orgId, COL.raBills).where("clientPoId", "==", so.clientPoId))).find((b) => b.status !== "CANCELLED");
      if (legacy) throw new ValidationError(`${so.number}'s client PO is already billed on its own running bills (RA-${legacy.raNumber}, ${legacy.number}). Continue billing there so the contract keeps one cumulative statement.`);
    }
    const bills = docs(await tx.get(col(orgId, COL.raBills).where("soId", "==", so.id)));
    const draft = bills.find((b) => b.status === "DRAFT") ?? null;
    const { lines, terms, gross, gst, amounts, st, credit, method } = await build(tx, so, bills, data, draft?.id);
    const userNotes = data.deductionNotes?.replace(/\s*Shortage \/ damage credit[\s\S]*$/, "").trim() || null;
    const today = startOfToday().toISOString().slice(0, 10);
    const others = bills.filter((b) => b.status !== "CANCELLED" && b.id !== draft?.id).sort((a, b) => b.raNumber - a.raNumber);
    const billDate = data.billDate ?? draft?.billDate ?? today;
    const periodTo = data.periodTo ?? billDate;
    const nextFrom = others.length ? plusDay(others[0]!.periodTo) : (so.orderDate as string);
    const periodFrom = data.periodFrom ?? draft?.periodFrom ?? (nextFrom > periodTo ? periodTo : nextFrom);
    if (periodTo < periodFrom) throw new ValidationError("The period ends before it starts.", { periodTo: "Before period start." });
    // Bill-to / ship-to / place of supply come from the order and are frozen on the bill. Orders made before the
    // address book have none: the client's registered address is copied as it is today.
    const party = (await partiesById(orgId)).get(so.partyId);
    const billTo = snapshotFrom(so.billTo) ?? (party ? registeredSnapshot(party) : null);
    const header = {
      billDate,
      periodFrom,
      periodTo,
      taxMode: so.taxMode ?? "INTRA",
      billingMethod: method,
      placeOfSupply: (so.placeOfSupply as string | undefined) ?? billTo?.stateCode ?? null,
      billTo,
      shipTo: snapshotFrom(so.shipTo),
      claimedAmount: enc.money(gross),
      retentionPct: enc.pct(data.retentionPct),
      retentionAmount: enc.money(amounts.retention),
      advanceRecovery: enc.money(amounts.advance),
      advanceRecoveryPct: data.advanceRecoveryPct === null || method === "TERMS" ? null : enc.pct(data.advanceRecoveryPct),
      /** GST taken off with the advance recovered (the advance bill already charged it). */
      advanceRecoveryGst: enc.money(amounts.advanceGst),
      otherDeductions: enc.money(data.otherDeductions),
      shortageCredit: enc.money(credit.amount),
      deductionNotes: [userNotes, credit.note].filter(Boolean).join(" ") || null,
      gstAmount: enc.money(gst),
      netPayable: enc.money(amounts.net),
      remarks: data.remarks,
      isFinal: data.isFinal,
      previousValue: enc.money(st.previousValue),
      previousBilled: enc.money(st.previousBilled),
      previousOutstanding: enc.money(st.previousOutstanding),
      receivedToDate: enc.money(st.receivedToDate),
    };
    const lineDocs = [...lines.map((l) => lineDoc(l)), ...terms.map((t) => termLineDoc(t))];
    if (draft) {
      tx.update(ref(orgId, COL.raBills, draft.id), { ...header, lines: lineDocs, ...bump() });
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "rabill.updated", entityType: "ra_bill", entityId: draft.id, projectId: so.projectId, summary: `Refreshed draft ${draft.number} (RA-${draft.raNumber}) on ${so.number}: this bill ₹${gross}, cumulative ₹${addMoney(st.previousValue, gross)}` });
      return { id: draft.id, number: draft.number as string, consolidated: true };
    }
    const raNumber = Math.max((so.raSeq ?? 0) as number, ...bills.map((b) => b.raNumber as number), 0) + 1;
    const guard = await claimUnique(tx, orgId, "ra_so", `${so.id}:${raNumber}`, so.id, () => new ConflictError("Another running bill was created for this order at the same time. Try again."));
    const number = await allocateDocNumber(tx, orgId, "RAB", new Date(`${billDate}T00:00:00Z`));
    const id = newId();
    guard();
    tx.update(soRef, { raSeq: raNumber });
    tx.create(ref(orgId, COL.raBills, id), {
      organizationId: orgId,
      number,
      raNumber,
      projectId: so.projectId,
      clientPoId: null,
      soId: so.id,
      partyId: so.partyId,
      ...header,
      status: "DRAFT",
      certifiedAmount: 0,
      engineerCertifiedById: null,
      engineerCertifiedAt: null,
      clientCertRef: null,
      clientCertDate: null,
      certifiedById: null,
      disputeNote: null,
      statusNote: null,
      version: 1,
      createdById: actor.id,
      submittedById: null,
      submittedAt: null,
      lines: lineDocs,
      createdAt: nowTs(),
      updatedAt: nowTs(),
    });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "rabill.created", entityType: "ra_bill", entityId: id, projectId: so.projectId, summary: `Prepared RA-${raNumber} (${number}) on ${so.number}: this bill ₹${gross}, cumulative ₹${addMoney(st.previousValue, gross)}, previous outstanding ₹${st.previousOutstanding}` });
    return { id, number, consolidated: false };
  });
  return result;
};

/** Certification amounts of a sales-order bill (READ phase done by the caller; pure). */
export function certifySoAmounts(bill: { retentionPct: string; otherDeductions: string; advanceRecovery: string; advanceRecoveryPct?: string | null; isFinal: boolean }, st: SoStatementFs, soTaxable: string, certifiedLines: { amount: string; gstRate: string; term?: boolean; advanceTerm?: boolean }[], otherDeductions: string) {
  const gross = addMoney(Z, ...certifiedLines.map((c) => c.amount));
  const gstGross = addMoney(Z, ...certifiedLines.map((c) => pctOf(c.amount, c.gstRate)));
  const qty = certifiedLines.filter((c) => !c.term);
  const keepAdvance = cmpMoney(bill.advanceRecovery, st.advanceAvailable) <= 0 ? bill.advanceRecovery : st.advanceAvailable;
  // A % recovery is re-worked on the certified value; a fixed ₹ recovery is kept (capped).
  const amounts = deductions({ gross, gst: gstGross, retentionPct: bill.retentionPct, otherDeductions, advanceRecovery: keepAdvance, advanceRecoveryPct: bill.advanceRecoveryPct ?? null, advanceAvailable: st.advanceAvailable, advanceReceived: st.advanceReceived, soTaxable, isFinal: bill.isFinal, recoveryBase: addMoney(Z, ...qty.map((c) => c.amount)), recoveryGst: addMoney(Z, ...qty.map((c) => pctOf(c.amount, c.gstRate))), gstAdjust: st.advanceMode === "BILLED", noRecovery: st.advanceMode === "NONE" || certifiedLines.some((c) => c.advanceTerm) });
  return { gross, gst: amounts.gst, amounts, statement: { previousValue: st.previousValue, previousBilled: st.previousBilled, previousOutstanding: st.previousOutstanding, receivedToDate: st.receivedToDate } };
}

export const soRunningBillPreview: Api["soRunningBillPreview"] = async (actor, soId) => {
  requirePermission(actor, "rabill.view");
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const so = await readSo(null, orgId, soId);
  if (!visible(so.projectId)) throw new NotFoundError("Sales order");
  const bills = await readSoBills(null, orgId, soId);
  const draft = bills.find((b) => b.status === "DRAFT") ?? null;
  const lines = await positions(null, orgId, so, bills, draft?.id);
  const st = await soStatementFs(null, orgId, so, bills, draft?.id);
  const credit = shortageCredit(lines);
  const method = methodOf(so);
  return {
    draft: draft ? { id: draft.id, number: draft.number as string } : null,
    method,
    lines,
    /** Payment-term instalments: due now, and (final bill) everything left. */
    terms: soTermClaims(so, bills, { excludeBillId: draft?.id }),
    finalTerms: method === "TERMS" ? soTermClaims(so, bills, { excludeBillId: draft?.id, final: true }) : [],
    statement: { previousValue: st.previousValue, previousBilled: st.previousBilled, previousOutstanding: st.previousOutstanding, receivedToDate: st.receivedToDate, advanceAvailable: st.advanceAvailable, advanceMode: st.advanceMode, advanceRecoveryPct: st.lastAdvancePct, hasFinal: st.hasFinal, finalShortageCredit: method === "TERMS" ? "0.00" : credit.amount, finalShortageNote: method === "TERMS" ? null : credit.note },
    previousBills: st.prev.map((p) => ({ id: p.id, number: p.number as string, raNumber: p.raNumber as number, status: p.status as string, billDate: new Date(`${p.billDate}T00:00:00Z`).toISOString(), netPayable: m2(p.netPayable) })),
  } as unknown as Awaited<ReturnType<Api["soRunningBillPreview"]>>;
};

/** Previous bills of the same order with what is still outstanding on each (bill page / PDF). */
export async function previousBillsWithOutstandingFs(orgId: string, soId: string, beforeRaNumber: number) {
  const so = await readSo(null, orgId, soId);
  const bills = (await readSoBills(null, orgId, soId)).filter((b) => b.status !== "CANCELLED" && b.raNumber < beforeRaNumber).sort((a, b) => a.raNumber - b.raNumber);
  if (!bills.length) return [];
  const settlement = computeRaSettlement(await readSettlementDocs(null, orgId, so.projectId));
  return bills.map((b) => {
    const st = settlement.bills.get(b.id);
    return { id: b.id, number: b.number as string, raNumber: b.raNumber as number, billDate: new Date(`${b.billDate}T00:00:00Z`).toISOString(), netPayable: m2(b.netPayable), received: st?.paid ?? "0.00", outstanding: st ? max0m(subMoney(st.due, st.paid)) : m2(b.netPayable) };
  });
}


