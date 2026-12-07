import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { COL } from "@/lib/firebase/paths";
import { col } from "@/lib/firebase/store";
import { dec } from "@/modules/commercial/core.fs";
import type { Api, IntegrityIssue } from "./integrity.types";

/**
 * Read-only stock reconciliation on Firestore (the stock reconciliation report plus the reservation
 * checks the Firestore design adds). Changes nothing.
 *
 * Errors (must be zero):
 *   ledger_vs_balance        balance onHand ≠ signed sum of its ledger entries (item–brand × location)
 *   negative_balance         a balance below zero
 *   balance_vs_total         item–brand currentQty ≠ Σ its location balances
 *   reserved_vs_reservations balance reserved / reservedBy ≠ Σ open quantity of ACTIVE reservations there
 *   grn_duplicate            a receipt line posted more than one live receipt movement
 *   grn_orphan               stock movements from a receipt that is not POSTED / REVERSED
 *   grn_missing              a posted receipt line with accepted qty but no stock movement
 *   po_accepted              PO line acceptedQty ≠ Σ accepted qty of its posted receipts
 *   bill_stock               any stock movement sourced from a supplier bill (bills never move stock)
 * Warnings:
 *   manual_after_grn         manual INWARD of the same item–brand / location / qty within 7 days of a receipt
 */
export const inventoryIntegrityReport: Api["inventoryIntegrityReport"] = async (organizationId) => {
  const all = async (name: (typeof COL)[keyof typeof COL]) => (await col(organizationId, name).get()).docs.map((d) => ({ ...d.data(), id: d.id }) as DocumentData & { id: string });
  const [balances, moves, reservations, itemBrands, grns, pos] = await Promise.all([all(COL.stockBalances), all(COL.stockMovements), all(COL.stockReservations), all(COL.itemBrands), all(COL.grns), all(COL.purchaseOrders)]);
  const issues: IntegrityIssue[] = [];
  const key = (ib: string, loc: string) => `${ib}__${loc}`;

  const ledger = new Map<string, number>();
  for (const m of moves) ledger.set(key(m.itemBrandId, m.locationId), (ledger.get(key(m.itemBrandId, m.locationId)) ?? 0) + (m.direction === "IN" ? m.quantity : -m.quantity));
  const balByKey = new Map(balances.map((b) => [key(b.itemBrandId, b.locationId), b]));
  for (const k of new Set([...ledger.keys(), ...balByKey.keys()])) {
    const b = balByKey.get(k);
    const onHand = b?.onHand ?? 0;
    const l = ledger.get(k) ?? 0;
    const [itemBrandId, locationId] = k.split("__") as [string, string];
    if (onHand !== l) issues.push({ code: "ledger_vs_balance", severity: "error", detail: `Balance ${dec.qty(onHand)} but ledger sums to ${dec.qty(l)}`, ref: { itemBrandId, locationId } });
    if (onHand < 0) issues.push({ code: "negative_balance", severity: "error", detail: `Balance is negative (${dec.qty(onHand)})`, ref: { itemBrandId, locationId } });
  }

  const sumByIb = new Map<string, number>();
  for (const b of balances) sumByIb.set(b.itemBrandId, (sumByIb.get(b.itemBrandId) ?? 0) + (b.onHand ?? 0));
  for (const ib of itemBrands) if ((ib.currentQty ?? 0) !== (sumByIb.get(ib.id) ?? 0)) issues.push({ code: "balance_vs_total", severity: "error", detail: `Item–brand total ${dec.qty(ib.currentQty ?? 0)} but location balances sum to ${dec.qty(sumByIb.get(ib.id) ?? 0)}`, ref: { itemBrandId: ib.id } });

  const resByKey = new Map<string, { total: number; by: Record<string, number> }>();
  for (const r of reservations) {
    if (r.status !== "ACTIVE") continue;
    const k = key(r.itemBrandId, r.locationId);
    const cur = resByKey.get(k) ?? { total: 0, by: {} };
    const open = (r.quantity ?? 0) - (r.issuedQty ?? 0);
    cur.total += open;
    cur.by[r.projectId] = (cur.by[r.projectId] ?? 0) + open;
    resByKey.set(k, cur);
  }
  for (const k of new Set([...resByKey.keys(), ...balances.filter((b) => (b.reserved ?? 0) !== 0).map((b) => key(b.itemBrandId, b.locationId))])) {
    const b = balByKey.get(k);
    const r = resByKey.get(k) ?? { total: 0, by: {} };
    const by = (b?.reservedBy ?? {}) as Record<string, number>;
    const projects = new Set([...Object.keys(by), ...Object.keys(r.by)]);
    const mismatch = (b?.reserved ?? 0) !== r.total || [...projects].some((p) => (by[p] ?? 0) !== (r.by[p] ?? 0));
    const [itemBrandId, locationId] = k.split("__") as [string, string];
    if (mismatch) issues.push({ code: "reserved_vs_reservations", severity: "error", detail: `Balance reserves ${dec.qty(b?.reserved ?? 0)} (${[...projects].map((p) => `${p.slice(0, 8)}: ${dec.qty(by[p] ?? 0)}`).join(", ")}) but active reservations hold ${dec.qty(r.total)} (${[...projects].map((p) => `${p.slice(0, 8)}: ${dec.qty(r.by[p] ?? 0)}`).join(", ")})`, ref: { itemBrandId, locationId } });
  }

  const grnById = new Map(grns.map((g) => [g.id, g]));
  const reversed = new Set(moves.map((m) => m.reversalOfId).filter(Boolean));
  const liveReceipts = new Map<string, number>();
  for (const m of moves) {
    if (m.sourceType === "supplier_bill" || m.sourceType === "bill") issues.push({ code: "bill_stock", severity: "error", detail: `Stock movement ${m.code} was posted from a supplier bill`, ref: { txnId: m.id } });
    if (m.sourceType !== "grn") continue;
    const g = grnById.get(m.sourceId);
    if (!g || !["POSTED", "REVERSED"].includes(g.status)) issues.push({ code: "grn_orphan", severity: "error", detail: `Stock movement ${m.code} from receipt ${g?.number ?? m.sourceId} which is ${g?.status ?? "missing"}`, ref: { grnId: m.sourceId } });
    if ((m.type === "RECEIPT" || m.type === "INWARD") && !reversed.has(m.id)) {
      const lineKey = String(m.idempotencyKey).split(":").slice(0, 3).join(":");
      liveReceipts.set(lineKey, (liveReceipts.get(lineKey) ?? 0) + 1);
    }
  }
  for (const [k, n] of liveReceipts) if (n > 1) issues.push({ code: "grn_duplicate", severity: "error", detail: `Receipt line posted ${n} live receipt movements`, ref: { grnId: k.split(":")[1] ?? null, lineId: k.split(":")[2] ?? null } });

  const posted = grns.filter((g) => g.status === "POSTED");
  const acceptedByPoLine = new Map<string, number>();
  for (const g of posted) {
    for (const l of (g.lines ?? []) as DocumentData[]) {
      if (l.poLineId) acceptedByPoLine.set(l.poLineId, (acceptedByPoLine.get(l.poLineId) ?? 0) + (l.acceptedQty ?? 0));
      if ((l.acceptedQty ?? 0) > 0 && !moves.some((m) => m.sourceType === "grn" && m.sourceId === g.id && m.itemBrandId === l.itemBrandId && m.direction === "IN")) issues.push({ code: "grn_missing", severity: "error", detail: `Posted receipt ${g.number} has an accepted line without a stock movement`, ref: { grnId: g.id, lineId: l.id } });
    }
  }
  for (const po of pos) for (const l of (po.lines ?? []) as DocumentData[]) if ((l.acceptedQty ?? 0) !== (acceptedByPoLine.get(l.id) ?? 0)) issues.push({ code: "po_accepted", severity: "error", detail: `PO ${po.number}: line accepted ${dec.qty(l.acceptedQty ?? 0)} but posted receipts total ${dec.qty(acceptedByPoLine.get(l.id) ?? 0)}`, ref: { poLineId: l.id } });

  const day = (s: string) => new Date(`${s}T00:00:00.000Z`).getTime();
  const receipts = moves.filter((m) => m.sourceType === "grn" && m.type === "RECEIPT" && grnById.get(m.sourceId)?.status === "POSTED");
  for (const m of moves) {
    if (m.type !== "INWARD" || (m.sourceType && m.sourceType !== "manual") || reversed.has(m.id)) continue;
    const r = receipts.find((x) => x.itemBrandId === m.itemBrandId && x.locationId === m.locationId && x.quantity === m.quantity && Math.abs(day(x.txnDate) - day(m.txnDate)) <= 7 * 86_400_000);
    if (r) issues.push({ code: "manual_after_grn", severity: "warning", detail: `Manual inward ${m.code} (${dec.qty(m.quantity)}) matches receipt ${grnById.get(r.sourceId)?.number} — check it is not the same delivery twice`, ref: { txnId: m.id } });
  }
  return { organizationId, errors: issues.filter((i) => i.severity === "error").length, warnings: issues.filter((i) => i.severity === "warning").length, issues };
};
