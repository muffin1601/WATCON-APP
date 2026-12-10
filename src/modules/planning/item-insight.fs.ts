import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { ForbiddenError } from "@/lib/errors";
import { COL } from "@/lib/firebase/paths";
import { col, toDate } from "@/lib/firebase/store";
import { dec } from "@/lib/firebase/numbers";
import { can, type Actor } from "@/lib/permissions/definitions";
import { itemBrandsById, partiesById, projectRefs, scopeFilter } from "@/modules/commercial/core.fs";
import type { ItemPurchaseInsight, SupplierRate } from "./item-insight.types";
export type { ItemPurchaseInsight, SupplierRate } from "./item-insight.types";

/** Draft / pending POs count as "on order"; these are the orders still to be delivered. */
const OPEN_PO = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"];
/** Orders whose rate is a real, agreed purchase price (for the rate history). */
const PRICED_PO = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"];
const OPEN_RFQ = ["DRAFT", "SENT", "RESPONSES_IN", "AWARD_PENDING"];

const iso = (v: unknown) => toDate(v)?.toISOString() ?? null;
const net = (rate: unknown, disc: unknown) => (Number(dec.rate(rate ?? 0)) * (1 - Number(dec.pct(disc ?? 0)) / 100)).toFixed(2);

/**
 * Everything purchasing needs for one item – brand without leaving material planning: supplier rate comparison
 * (quotations + past agreed POs), open purchase orders and open rate enquiries. Read-only. POs / enquiries of
 * projects the user may not see are left out; rates are organisation-wide purchasing knowledge.
 */
export async function itemPurchaseInsightFs(actor: Actor, itemBrandId: string): Promise<ItemPurchaseInsight> {
  if (!can(actor, "mrp.view") && !can(actor, "po.view") && !can(actor, "rfq.view")) throw new ForbiddenError();
  const orgId = actor.organizationId;
  const [names, parties, projects, visible, poSnap, quoteSnap, rfqSnap] = await Promise.all([
    itemBrandsById(orgId),
    partiesById(orgId),
    projectRefs(orgId),
    scopeFilter(actor),
    // One indexed lookup: POs keep the list of their item – brands.
    can(actor, "po.view") ? col(orgId, COL.purchaseOrders).where("itemBrandIds", "array-contains", itemBrandId).get() : null,
    can(actor, "rfq.view") ? col(orgId, COL.supplierQuotations).where("status", "in", ["RECEIVED", "AWARDED"]).get() : null,
    can(actor, "rfq.view") ? col(orgId, COL.rfqs).where("status", "in", OPEN_RFQ).get() : null,
  ]);
  const ib = names.get(itemBrandId);
  const partyName = (id: string) => parties.get(id)?.name ?? "—";
  const projectCode = (id: string | null | undefined) => projects(id)?.code ?? null;
  const today = Date.now();

  // Latest rate per supplier: a still-valid quotation wins over an older PO price; otherwise the most recent wins.
  const best = new Map<string, SupplierRate & { t: number; valid: boolean }>();
  const offer = (r: SupplierRate & { t: number; valid: boolean }) => {
    const cur = best.get(r.partyId);
    if (!cur || (r.valid && !cur.valid) || (r.valid === cur.valid && r.t > cur.t)) best.set(r.partyId, r);
  };
  for (const d of quoteSnap?.docs ?? []) {
    const q = d.data() as DocumentData;
    for (const l of (q.lines ?? []) as DocumentData[]) {
      if (l.itemBrandId !== itemBrandId) continue;
      const validUntil = iso(q.validUntil);
      const expired = !!validUntil && new Date(validUntil).getTime() < today;
      offer({ partyId: q.partyId, partyName: partyName(q.partyId), netRate: net(l.rate, l.discountPct), rate: dec.rate(l.rate ?? 0), discountPct: dec.pct(l.discountPct ?? 0), gstRate: dec.pct(l.gstRate ?? 0), source: "QUOTE", number: q.number, href: `/rate-enquiries/${q.rfqId}`, date: iso(q.quoteDate), validUntil, expired, lowest: false, t: toDate(q.quoteDate)?.getTime() ?? 0, valid: !expired });
    }
  }
  const openPos: ItemPurchaseInsight["openPos"] = [];
  for (const d of poSnap?.docs ?? []) {
    const p = d.data() as DocumentData;
    const lines = ((p.lines ?? []) as DocumentData[]).filter((l) => l.itemBrandId === itemBrandId);
    if (!lines.length) continue;
    if (PRICED_PO.includes(p.status)) {
      const l = lines[0]!;
      offer({ partyId: p.partyId, partyName: partyName(p.partyId), netRate: net(l.rate, l.discountPct), rate: dec.rate(l.rate ?? 0), discountPct: dec.pct(l.discountPct ?? 0), gstRate: dec.pct(l.gstRate ?? 0), source: "PO", number: p.number, href: `/purchase-orders/${d.id}`, date: iso(p.orderDate), validUntil: null, expired: false, lowest: false, t: toDate(p.orderDate)?.getTime() ?? 0, valid: false });
    }
    if (OPEN_PO.includes(p.status) && visible(p.projectId)) {
      const ordered = lines.reduce((a, l) => a + Number(dec.qty(l.quantity ?? 0)), 0);
      const received = lines.reduce((a, l) => a + Number(dec.qty(l.receivedQty ?? 0)), 0);
      const deliverable = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(p.status);
      openPos.push({ id: d.id, number: p.number, status: p.status, supplier: partyName(p.partyId), project: projectCode(p.projectId), ordered: String(ordered), received: String(received), expectedDate: iso(p.expectedDate), href: `/purchase-orders/${d.id}`, receiptHref: deliverable && can(actor, "grn.create") ? `/site-receipts/new?poId=${d.id}` : null });
    }
  }
  const rates = [...best.values()].sort((a, b) => Number(a.expired) - Number(b.expired) || Number(a.netRate) - Number(b.netRate)).map((r): SupplierRate => ({ partyId: r.partyId, partyName: r.partyName, netRate: r.netRate, rate: r.rate, discountPct: r.discountPct, gstRate: r.gstRate, source: r.source, number: r.number, href: r.href, date: r.date, validUntil: r.validUntil, expired: r.expired, lowest: false }));
  const firstValid = rates.find((r) => !r.expired);
  if (firstValid) firstValid.lowest = true;

  const quoteCount = new Map<string, number>();
  for (const d of quoteSnap?.docs ?? []) quoteCount.set(d.get("rfqId"), (quoteCount.get(d.get("rfqId")) ?? 0) + 1);
  const openRfqs: ItemPurchaseInsight["openRfqs"] = [];
  for (const d of rfqSnap?.docs ?? []) {
    const r = d.data() as DocumentData;
    if (!visible(r.projectId)) continue;
    const lines = ((r.lines ?? []) as DocumentData[]).filter((l) => l.itemBrandId === itemBrandId);
    if (!lines.length) continue;
    openRfqs.push({ id: d.id, number: r.number, status: r.status, project: projectCode(r.projectId), quantity: String(lines.reduce((a, l) => a + Number(dec.qty(l.quantity ?? 0)), 0)), quotes: quoteCount.get(d.id) ?? 0, href: `/rate-enquiries/${d.id}` });
  }
  openPos.sort((a, b) => (a.expectedDate ?? "9").localeCompare(b.expectedDate ?? "9"));
  return { item: { name: ib?.item.name ?? "Item", code: ib?.item.code ?? "", unit: ib?.item.unit ?? "", brand: ib?.brand.name ?? "" }, rates, openPos: openPos.slice(0, 20), openRfqs: openRfqs.slice(0, 20) };
}
