import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, nowTs, ref, toDateReq } from "@/lib/firebase/store";
import { addMoney, cmpMoney, subMoney } from "@/lib/money";
import { dec } from "@/lib/firebase/numbers";
import { RA_CERTIFIED } from "./shared";
import type { RaSettlement } from "./ra-settlement";

/**
 * Client-money settlement on Firestore (same rule as ra-settlement.ts, owner rule 2026-12-02):
 * posted client receipts settle CERTIFIED RUNNING BILLS, oldest bill first; SO-tied receipts pay that order's
 * bills only, project-level receipts pay any bill of the project; what is left is the client's advance.
 * Calculated, never stored per receipt — only the bill STATUS (PAID / PARTIALLY_PAID / CLIENT_CERTIFIED) is
 * kept in step, inside the transaction of whatever changed client money or certified bills.
 *
 * Money is held as scaled integers in the documents (×100); the arithmetic below runs on decimal strings via
 * lib/money so nothing is ever a float.
 */

type D = DocumentData & { id: string };
export type RaSettlementDocs = { bills: D[]; receipts: D[] };
/** Documents the caller's transaction is about to write: id → new document (null = no longer counts). */
export type RaSettlementPatch = { bills?: Map<string, D | null>; receipts?: Map<string, D | null> };

const m2 = (v: unknown) => dec.money(v ?? 0);
const minMoney = (a: string, b: string) => (cmpMoney(a, b) <= 0 ? a : b);
const max0 = (v: string) => (cmpMoney(v, "0") > 0 ? v : "0.00");
const isCertified = (s: unknown) => (RA_CERTIFIED as readonly string[]).includes(String(s));
const isLiveReceipt = (p: DocumentData) => p.direction === "IN" && p.status === "POSTED" && !p.refundOfId;

/** READ phase: every certified bill and every posted client receipt of the project (locked when `tx` is given). */
export async function readSettlementDocs(tx: Transaction | null, orgId: string, projectId: string): Promise<RaSettlementDocs> {
  const billQ = col(orgId, COL.raBills).where("projectId", "==", projectId).where("status", "in", [...RA_CERTIFIED]);
  const payQ = col(orgId, COL.payments).where("projectId", "==", projectId).where("direction", "==", "IN").where("status", "==", "POSTED");
  const [b, p] = await Promise.all([tx ? tx.get(billQ) : billQ.get(), tx ? tx.get(payQ) : payQ.get()]);
  return { bills: b.docs.map((d) => ({ ...d.data(), id: d.id })), receipts: p.docs.map((d) => ({ ...d.data(), id: d.id })) };
}

/** Applies the caller's pending writes on top of what was read. */
export function applyPatch(docs: RaSettlementDocs, patch?: RaSettlementPatch): RaSettlementDocs {
  if (!patch) return docs;
  const merge = (rows: D[], over: Map<string, D | null> | undefined, keep: (d: D) => boolean) => {
    if (!over) return rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const [id, d] of over) {
      if (d && keep(d)) byId.set(id, d);
      else byId.delete(id);
    }
    return [...byId.values()];
  };
  return { bills: merge(docs.bills, patch.bills, (d) => isCertified(d.status)), receipts: merge(docs.receipts, patch.receipts, isLiveReceipt) };
}

const billOrder = (a: D, b: D) => String(a.billDate).localeCompare(String(b.billDate)) || (a.raNumber ?? 0) - (b.raNumber ?? 0) || toDateReq(a.createdAt).getTime() - toDateReq(b.createdAt).getTime();
const receiptOrder = (a: D, b: D) => String(a.paymentDate).localeCompare(String(b.paymentDate)) || toDateReq(a.createdAt).getTime() - toDateReq(b.createdAt).getTime();

/** Pure calculation: certified bills oldest first, receipts oldest first, SO-tied receipts first. */
export function computeRaSettlement(docs: RaSettlementDocs): RaSettlement {
  const billRows = [...docs.bills].filter((b) => isCertified(b.status)).sort(billOrder);
  const receiptRows = [...docs.receipts].filter(isLiveReceipt).sort(receiptOrder);
  const bills: RaSettlement["bills"] = new Map(billRows.map((b) => [b.id, { number: b.number, soId: b.soId ?? null, due: m2(b.netPayable), paid: "0.00", recovered: "0.00" }]));
  const receipts: RaSettlement["receipts"] = new Map(
    receiptRows.map((r) => {
      const pool = max0(subMoney(addMoney(m2(r.amount), m2(r.tdsAmount)), m2(r.refundedAmount)));
      return [r.id, { number: r.number, soId: r.soId ?? null, pool, applied: "0.00", free: pool }];
    }),
  );
  const applications: RaSettlement["applications"] = new Map();
  // Receipts marked as an ADVANCE never pay bills: each certified bill RECOVERS part of the advance instead
  // (its advanceRecovery, already deducted from its net payable). SO-tied advances cover that order's bills first,
  // then project-level advances; whatever is not recovered yet stays free (refundable).
  const isAdv = (r: D) => r.isAdvance === true;
  const recoverLeft = new Map(billRows.map((b) => [b.id, m2(b.advanceRecovery)]));
  const recover = (receiptIds: string[], eligible: (bill: { soId: string | null }, receipt: { soId: string | null }) => boolean) => {
    for (const rid of receiptIds) {
      const r = receipts.get(rid)!;
      for (const [bid, b] of bills) {
        if (cmpMoney(r.free, "0") <= 0) break;
        if (!eligible(b, r)) continue;
        const open = recoverLeft.get(bid) ?? "0.00";
        if (cmpMoney(open, "0") <= 0) continue;
        const amount = minMoney(open, r.free);
        recoverLeft.set(bid, subMoney(open, amount));
        b.recovered = addMoney(b.recovered, amount);
        r.applied = addMoney(r.applied, amount);
        r.free = subMoney(r.free, amount);
        applications.set(rid, [...(applications.get(rid) ?? []), { billId: bid, number: `${b.number} (advance recovered)`, amount }]);
      }
    }
  };
  recover(receiptRows.filter((r) => isAdv(r) && r.soId).map((r) => r.id), (b, r) => b.soId === r.soId);
  recover(receiptRows.filter((r) => isAdv(r) && !r.soId).map((r) => r.id), () => true);
  const apply = (receiptIds: string[], eligible: (bill: { soId: string | null }, receipt: { soId: string | null }) => boolean) => {
    for (const rid of receiptIds) {
      const r = receipts.get(rid)!;
      for (const [bid, b] of bills) {
        if (cmpMoney(r.free, "0") <= 0) break;
        if (!eligible(b, r)) continue;
        const open = subMoney(b.due, b.paid);
        if (cmpMoney(open, "0") <= 0) continue;
        const amount = minMoney(open, r.free);
        b.paid = addMoney(b.paid, amount);
        r.applied = addMoney(r.applied, amount);
        r.free = subMoney(r.free, amount);
        applications.set(rid, [...(applications.get(rid) ?? []), { billId: bid, number: b.number, amount }]);
      }
    }
  };
  apply(receiptRows.filter((r) => !isAdv(r) && r.soId).map((r) => r.id), (b, r) => b.soId === r.soId);
  apply(receiptRows.filter((r) => !isAdv(r) && !r.soId).map((r) => r.id), () => true);
  return { bills, receipts, applications };
}

/** Settlement outside a transaction (page reads). */
export async function raSettlementFs(orgId: string, projectId: string): Promise<RaSettlement> {
  return computeRaSettlement(await readSettlementDocs(null, orgId, projectId));
}

/** The bill status a settlement implies. An unpaid bill keeps INVOICED (legacy) or falls back to CLIENT_CERTIFIED. */
export function settledStatus(current: string, due: string, paid: string): string {
  if (cmpMoney(paid, due) >= 0) return "PAID";
  if (cmpMoney(paid, "0") > 0) return "PARTIALLY_PAID";
  return current === "INVOICED" ? "INVOICED" : "CLIENT_CERTIFIED";
}

/**
 * Transaction helper — READ phase. Reads the project's certified bills and receipts (locking them), applies the
 * caller's pending writes (`patch`), computes the settlement and returns the WRITE-phase function that brings every
 * affected bill's status in line (version +1, audited). Call it after the caller's other reads and run the returned
 * function AFTER the caller's own writes (so a bill the caller just certified is only touched if its status differs).
 */
export async function prepareRaPaymentRefresh(tx: Transaction, orgId: string, projectId: string | null | undefined, actorId: string | null, patch?: RaSettlementPatch): Promise<() => void> {
  if (!projectId) return () => undefined;
  const docs = applyPatch(await readSettlementDocs(tx, orgId, projectId), patch);
  const s = computeRaSettlement(docs);
  const writers: (() => void)[] = [];
  for (const b of docs.bills) {
    const st = s.bills.get(b.id);
    if (!st) continue;
    const status = settledStatus(String(b.status), st.due, st.paid);
    if (status === b.status) continue;
    writers.push(() => {
      tx.update(ref(orgId, COL.raBills, b.id), { status, version: FieldValue.increment(1), updatedAt: nowTs() });
      auditTx(tx, { organizationId: orgId, actorId, action: "rabill.payment_status", entityType: "ra_bill", entityId: b.id, projectId, summary: `${b.number}: ${status === "PAID" ? "fully paid" : status === "PARTIALLY_PAID" ? `part paid (${st.paid} of ${st.due})` : "no payment applied"} from client payments` });
    });
  }
  return () => writers.forEach((w) => w());
}
