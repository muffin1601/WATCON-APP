import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { dec } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { col } from "@/lib/firebase/store";
import type { Api } from "./performance.types";

/**
 * Supplier reliability on Firestore (performance.ts): posted receipts against each supplier's POs.
 *   on-time %   = receipts dated on/before the PO's expected date ÷ receipts with an expected date
 *   rejection % = (damaged + rejected) ÷ received quantity
 */
export const supplierPerformance: Api["supplierPerformance"] = async (organizationId, partyIds) => {
  if (partyIds && !partyIds.length) return new Map();
  const want = partyIds ? new Set(partyIds) : null;
  const [poSnap, grnSnap] = await Promise.all([
    col(organizationId, COL.purchaseOrders).where("status", "in", ["PENDING_APPROVAL", "APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"]).get(),
    col(organizationId, COL.grns).where("status", "==", "POSTED").get(),
  ]);
  type Acc = { receipts: number; dated: number; onTime: number; received: number; rejected: number; poCount: number; poValue: number };
  const pos = new Map<string, DocumentData>();
  const acc = new Map<string, Acc>();
  const get = (p: string) => {
    if (!acc.has(p)) acc.set(p, { receipts: 0, dated: 0, onTime: 0, received: 0, rejected: 0, poCount: 0, poValue: 0 });
    return acc.get(p)!;
  };
  for (const d of poSnap.docs) {
    const po = d.data();
    if (want && !want.has(po.partyId)) continue;
    pos.set(d.id, po);
    const a = get(po.partyId);
    a.poCount += 1;
    a.poValue += po.total ?? 0;
  }
  for (const d of grnSnap.docs) {
    const g = d.data();
    const po = g.poId ? pos.get(g.poId) : undefined;
    if (!po) continue;
    const a = get(po.partyId);
    a.receipts += 1;
    if (po.expectedDate) {
      a.dated += 1;
      if (String(g.receiptDate) <= String(po.expectedDate)) a.onTime += 1;
    }
    for (const l of (g.lines ?? []) as DocumentData[]) {
      a.received += l.receivedQty ?? 0;
      a.rejected += (l.damagedQty ?? 0) + (l.rejectedQty ?? 0);
    }
  }
  return new Map(
    [...acc].map(([partyId, a]) => [
      partyId,
      { partyId, receipts: a.receipts, onTime: a.onTime, onTimePct: a.dated ? Math.round((a.onTime / a.dated) * 1000) / 10 : null, received: dec.qty(a.received), rejected: dec.qty(a.rejected), rejectionPct: a.received > 0 ? Math.round((a.rejected / a.received) * 1000) / 10 : null, poCount: a.poCount, poValue: dec.money(a.poValue) },
    ]),
  );
};
