import "server-only";
import { db } from "@/lib/db";
import { addQty, cmpQty, fmtQty, qtyUnits, subQty } from "@/lib/money";
import { canAny, type Actor } from "@/lib/permissions/definitions";
import { ForbiddenError } from "@/lib/errors";
import { dec3 } from "@/modules/commercial/core";

/**
 * Where the warehouse stock of one item–brand stands for a project (Batch 5): what is on hand, what is reserved for
 * THIS project / its Sales Orders (shown separately), what other projects have reserved (by project and order),
 * and what is therefore really free. Stock reserved for another project can only be used after that project's
 * reservation is released by a user who may see that project.
 */
export async function stockBreakdown(actor: Actor, opts: { itemBrandId: string; projectId?: string | null }) {
  if (!canAny(actor, "items.view", "mrp.view")) throw new ForbiddenError();
  const org = actor.organizationId;
  const [balances, reservations, orders, ib] = await Promise.all([
    db.stockBalance.findMany({ where: { itemBrandId: opts.itemBrandId, location: { organizationId: org } }, select: { onHand: true, location: { select: { type: true, name: true } } } }),
    db.stockReservation.findMany({ where: { organizationId: org, itemBrandId: opts.itemBrandId, status: "ACTIVE" }, select: { id: true, quantity: true, issuedQty: true, projectId: true, project: { select: { code: true, name: true } }, location: { select: { name: true, type: true } } } }),
    db.soLine.findMany({ where: { itemBrandId: opts.itemBrandId, kind: "MATERIAL", so: { organizationId: org, status: { in: ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED"] } } }, select: { quantity: true, so: { select: { number: true, projectId: true } } } }),
    db.itemBrand.findFirst({ where: { id: opts.itemBrandId, organizationId: org }, select: { item: { select: { name: true, unit: true } }, brand: { select: { name: true } } } }),
  ]);
  const wh = balances.filter((b) => b.location.type === "WAREHOUSE").reduce((a, b) => addQty(a, dec3(b.onHand)), "0");
  const site = balances.filter((b) => b.location.type === "SITE").reduce((a, b) => addQty(a, dec3(b.onHand)), "0");
  const open = (r: (typeof reservations)[number]) => subQty(dec3(r.quantity), dec3(r.issuedQty));
  const byProject = new Map<string, { projectId: string; code: string; name: string; quantity: string; orders: Set<string> }>();
  for (const r of reservations.filter((x) => x.location.type === "WAREHOUSE")) {
    const cur = byProject.get(r.projectId) ?? { projectId: r.projectId, code: r.project.code, name: r.project.name, quantity: "0", orders: new Set<string>() };
    cur.quantity = addQty(cur.quantity, open(r));
    byProject.set(r.projectId, cur);
  }
  for (const o of orders) byProject.get(o.so.projectId)?.orders.add(o.so.number);
  const rows = [...byProject.values()].map((p) => ({ projectId: p.projectId, code: p.code, name: p.name, quantity: p.quantity, salesOrders: [...p.orders].sort() }));
  const mine = rows.find((r) => r.projectId === opts.projectId) ?? null;
  const others = rows.filter((r) => r.projectId !== opts.projectId && cmpQty(r.quantity, "0") > 0).sort((a, b) => a.code.localeCompare(b.code));
  const reservedAll = rows.reduce((a, r) => addQty(a, r.quantity), "0");
  const freeRaw = subQty(wh, reservedAll);
  return {
    item: ib ? `${ib.item.name} – ${ib.brand.name}` : "Item",
    unit: ib?.item.unit ?? "",
    warehouseOnHand: fmtQty(qtyUnits(wh)),
    atSites: fmtQty(qtyUnits(site)),
    reservedForThisProject: mine ? { quantity: mine.quantity, salesOrders: mine.salesOrders } : { quantity: "0", salesOrders: [] as string[] },
    reservedForOthers: others,
    reservedForOthersTotal: others.reduce((a, r) => addQty(a, r.quantity), "0"),
    free: cmpQty(freeRaw, "0") > 0 ? freeRaw : "0",
  };
}
