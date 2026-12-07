import "server-only";
import { ForbiddenError } from "@/lib/errors";
import { COL } from "@/lib/firebase/paths";
import { col } from "@/lib/firebase/store";
import { can } from "@/lib/permissions/definitions";
import { dec, enc, itemBrandsById, locationsById, OPEN_FOR_RECEIPT } from "@/modules/commercial/core.fs";
import type { Api, OverviewRow } from "./overview.types";
import { overviewQuerySchema } from "./overview.shared";

/**
 * The item-brand stock overview: the same figures from the balance documents (on hand +
 * reserved per location) and the open purchase orders (incoming = ordered − accepted).
 */
export const stockOverview: Api["stockOverview"] = async (actor, raw) => {
  if (!can(actor, "items.view")) throw new ForbiddenError();
  const q = overviewQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const [names, locs, balances, pos] = await Promise.all([itemBrandsById(orgId), locationsById(orgId), col(orgId, COL.stockBalances).get(), col(orgId, COL.purchaseOrders).where("status", "in", [...OPEN_FOR_RECEIPT]).get()]);
  type Acc = { WAREHOUSE: number; SITE: number; TRANSIT: number; QUARANTINE: number; reserved: number; reservedWh: number; incoming: number };
  const acc = new Map<string, Acc>();
  const get = (ib: string) => acc.get(ib) ?? (acc.set(ib, { WAREHOUSE: 0, SITE: 0, TRANSIT: 0, QUARANTINE: 0, reserved: 0, reservedWh: 0, incoming: 0 }), acc.get(ib)!);
  for (const b of balances.docs) {
    const a = get(b.get("itemBrandId"));
    const type = (locs.get(b.get("locationId"))?.type ?? "WAREHOUSE") as keyof Acc;
    a[type] += b.get("onHand") ?? 0;
    a.reserved += b.get("reserved") ?? 0;
    if (type === "WAREHOUSE") a.reservedWh += b.get("reserved") ?? 0;
  }
  for (const p of pos.docs) for (const l of (p.get("lines") ?? []) as { itemBrandId: string; quantity?: number; acceptedQty?: number }[]) get(l.itemBrandId).incoming += Math.max(0, (l.quantity ?? 0) - (l.acceptedQty ?? 0));
  const ql = q.q?.toLowerCase();
  const all: OverviewRow[] = [...names.values()]
    .filter((ib) => ib.item.status === "ACTIVE" && (!ql || [ib.item.name, ib.item.code, ib.brand.name].some((s) => s.toLowerCase().includes(ql))))
    .sort((a, b) => a.item.name.localeCompare(b.item.name) || a.brand.name.localeCompare(b.brand.name))
    .map((ib) => {
      const a = get(ib.id);
      const available = Math.max(0, a.WAREHOUSE - a.reservedWh);
      const projected = available + a.incoming;
      const minimum = ib.reorderLevel !== null ? enc.qty(ib.reorderLevel) : null;
      const target = ib.targetStock !== null ? enc.qty(ib.targetStock) : minimum;
      const reorder = minimum !== null && target !== null && projected <= minimum && target > projected ? target - projected : 0;
      return { itemBrandId: ib.id, item: { id: ib.item.id, code: ib.item.code, name: ib.item.name, unit: ib.item.unit }, brand: ib.brand.name, physical: dec.qty(a.WAREHOUSE + a.SITE), reserved: dec.qty(a.reserved), available: dec.qty(available), incoming: dec.qty(a.incoming), inTransit: dec.qty(a.TRANSIT), site: dec.qty(a.SITE), damaged: dec.qty(a.QUARANTINE), reorderLevel: ib.reorderLevel, targetStock: ib.targetStock, reorderQty: dec.qty(reorder) };
    });
  const filtered = all.filter((r) => (q.filter === "reorder" ? r.reorderQty !== "0" : q.filter === "in-stock" ? r.physical !== "0" || r.inTransit !== "0" || r.damaged !== "0" : true));
  return { rows: filtered.slice((q.page - 1) * q.pageSize, q.page * q.pageSize), total: filtered.length, page: q.page, pageSize: q.pageSize, query: q, reorderCount: all.filter((r) => r.reorderQty !== "0").length };
};
