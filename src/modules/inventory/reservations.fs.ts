import "server-only";
import { z } from "zod";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { projectVisible, projectsById, usersById } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, ref, toDateReq } from "@/lib/firebase/store";
import { canAny, type Actor } from "@/lib/permissions/definitions";
import { optionalText, uuid } from "@/lib/validations/common";
import { parseInput, requirePermission } from "@/modules/commercial/core";
import { CONFIRMED_SO, assertProjectUsableFs, assertProjectVisibleFs, dec, enc, itemBrandsById, lineBrandIds, locationsById, pmAuthorityUsed, pmRef, readPm, requiredScopeFilter, soAuthorityFs } from "@/modules/commercial/core.fs";
import { startOfToday } from "@/modules/tasks/rules";
import { StockPosting, openOf } from "./engine.fs";
import type { Api as LocApi } from "./locations.types";
import { quantity } from "./validation";

/**
 * Stock reservations on Firestore (Batch 5 rules + Batch 3 automatic reservation).
 *
 *  - A reservation needs the item on a CONFIRMED Sales Order of the project and can never exceed
 *    what the orders still need: total − already sent / delivered − already reserved.
 *  - Reservations change the balance document of the location (`reserved`, `reservedBy`) in the
 *    same transaction, so two people can never reserve the same units (the balance is locked).
 *  - Stock reserved for another project is not available to you; only a user who may see that
 *    project releases it (authorised reassignment = release + reserve, both audited).
 *  - Confirming a Sales Order (or approving its amendment) reserves free warehouse stock for it
 *    automatically, up to what it still needs, so nothing is bought that the stores already hold.
 */

const chunks = <T,>(xs: T[], n = 30) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** Balances of these item–brands at every location (inside a transaction → locked). */
export async function balancesFor(tx: Transaction | null, orgId: string, itemBrandIds: string[]): Promise<DocumentData[]> {
  const out: DocumentData[] = [];
  for (const part of chunks([...new Set(itemBrandIds)])) {
    const q = col(orgId, COL.stockBalances).where("itemBrandId", "in", part);
    const snap = tx ? await tx.get(q) : await q.get();
    out.push(...snap.docs.map((d) => ({ ...d.data(), id: d.id })));
  }
  return out;
}

/**
 * READ phase helper: queues automatic reservations of FREE warehouse stock for a project, up to
 * what its confirmed Sales Orders still need (need − sent / delivered − already reserved anywhere).
 * `extraLines` = material lines of an order this same transaction confirms (still DRAFT in the
 * snapshot). Returns what was queued; `stock.prepare()` re-validates under the same locks.
 */
export async function queueAutoReservations(tx: Transaction, stock: StockPosting, orgId: string, projectId: string, opts: { soId?: string | null; extraLines?: { itemBrandId: string; quantity: number; brands?: string[] }[]; excludeSoId?: string | null } = {}): Promise<{ itemBrandId: string; locationId: string; quantity: string }[]> {
  const sos = await tx.get(col(orgId, COL.salesOrders).where("projectId", "==", projectId).where("status", "in", [...CONFIRMED_SO]));
  const names = await itemBrandsById(orgId);
  // Per item: Σ quantity and every brand allowed for it (any of them may be reserved).
  const groups = new Map<string, { total: number; brands: Set<string> }>();
  const add = (brands: string[], qty: number) => {
    if (!brands.length) return;
    const gid = names.get(brands[0]!)?.itemId ?? brands[0]!;
    const g = groups.get(gid) ?? { total: 0, brands: new Set<string>() };
    g.total += qty;
    for (const b of brands) g.brands.add(b);
    groups.set(gid, g);
  };
  for (const so of sos.docs) {
    if (opts.excludeSoId && so.id === opts.excludeSoId) continue;
    for (const l of (so.get("lines") ?? []) as DocumentData[]) if (l.kind === "MATERIAL" && l.itemBrandId) add(lineBrandIds(l), l.quantity ?? 0);
  }
  for (const l of opts.extraLines ?? []) add(l.brands?.length ? l.brands : [l.itemBrandId], l.quantity);
  const ibs = [...new Set([...groups.values()].flatMap((g) => [...g.brands]))];
  if (!ibs.length) return [];
  const [pms, balances, locs] = await Promise.all([tx.getAll(...ibs.map((ib) => pmRef(orgId, projectId, ib))), balancesFor(tx, orgId, ibs), locationsById(orgId)]);
  const usedOf = new Map(ibs.map((ib, i) => [ib, Math.max(0, pmAuthorityUsed(readPm(pms[i]!.data())))]));
  const queued: { itemBrandId: string; locationId: string; quantity: string }[] = [];
  for (const g of groups.values()) {
    const brands = [...g.brands];
    const used = brands.reduce((a, b) => a + (usedOf.get(b) ?? 0), 0);
    const reservedMine = balances.filter((b) => g.brands.has(b.itemBrandId)).reduce((a, b) => a + (b.reservedBy?.[projectId] ?? 0), 0);
    let need = g.total - used - reservedMine;
    if (need <= 0) continue;
    const sources = balances
      .filter((b) => g.brands.has(b.itemBrandId) && locs.get(b.locationId)?.type === "WAREHOUSE" && locs.get(b.locationId)?.status === "ACTIVE")
      .map((b) => ({ itemBrandId: b.itemBrandId as string, locationId: b.locationId as string, free: (b.onHand ?? 0) - (b.reserved ?? 0), system: locs.get(b.locationId)!.isSystem }))
      .filter((b) => b.free > 0)
      .sort((a, b) => Number(b.system) - Number(a.system) || b.free - a.free);
    for (const src of sources) {
      if (need <= 0) break;
      const take = Math.min(need, src.free);
      need -= take;
      stock.reserve({ projectId, soId: opts.soId ?? null, itemBrandId: src.itemBrandId, locationId: src.locationId, quantity: dec.qty(take), notes: "Reserved automatically for the confirmed Sales Order", auto: true });
      queued.push({ itemBrandId: src.itemBrandId, locationId: src.locationId, quantity: dec.qty(take) });
    }
  }
  return queued;
}

// ─────────────────────────── Services (same contracts as locations.pg) ───────────────────────────

const reserveSchema = z.object({ projectId: uuid, itemBrandId: uuid, locationId: uuid, quantity, notes: optionalText("Notes", 300) });

export const reserveStock: LocApi["reserveStock"] = async (actor, input) => {
  requirePermission(actor, "stock.reserve");
  const data = parseInput(reserveSchema, input);
  const project = await assertProjectUsableFs(actor, data.projectId);
  const orgId = actor.organizationId;
  const names = await itemBrandsById(orgId);
  const result = await adminDb().runTransaction(async (tx) => {
    const stock = new StockPosting(tx, orgId, actor.id, startOfToday());
    // Reservations follow the confirmed Sales Order: only its items, never above what it still needs.
    const auth = (await soAuthorityFs(tx, orgId, data.projectId, [data.itemBrandId], names)).get(data.itemBrandId)!;
    if (enc.qty(auth.total) <= 0) throw new ValidationError(`${auth.name} is not on a confirmed Sales Order of ${project.code}, so it cannot be reserved for the project.`, { itemBrandId: "Not on the Sales Order." });
    // Every allowed brand of the item shares the Sales Order's allowance.
    const balances = await balancesFor(tx, orgId, auth.brands);
    const mine = balances.reduce((a, b) => a + (b.reservedBy?.[data.projectId] ?? 0), 0);
    const room = enc.qty(auth.remaining) - mine;
    if (room < enc.qty(data.quantity)) throw new ValidationError(`${project.code} can reserve at most ${dec.qty(Math.max(0, room))} more of ${auth.name}: the Sales Order carries ${auth.total}, ${auth.used} is already sent / delivered and ${dec.qty(mine)} is reserved.`, { quantity: "More than the Sales Order still needs." });
    stock.reserve({ projectId: data.projectId, itemBrandId: data.itemBrandId, locationId: data.locationId, quantity: data.quantity, notes: data.notes });
    await stock.prepare();
    stock.commit();
    const created = stock.reservationsCreated[0]!;
    const loc = stock.locs.get(data.locationId)!;
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "stock.reserved", entityType: "reservation", entityId: created.id, projectId: data.projectId, summary: `Reserved ${data.quantity} ${names.get(data.itemBrandId)!.item.name} (${names.get(data.itemBrandId)!.brand.name}) at ${loc.name} for ${project.code}` });
    return created;
  });
  const ib = names.get(data.itemBrandId)!;
  return { id: result.id, organizationId: orgId, projectId: data.projectId, itemBrandId: data.itemBrandId, locationId: data.locationId, quantity: data.quantity, issuedQty: "0", status: "ACTIVE", notes: data.notes, createdById: actor.id, createdAt: new Date(), releasedAt: null, itemBrand: { item: { name: ib.item.name }, brand: { name: ib.brand.name } } } as unknown as Awaited<ReturnType<LocApi["reserveStock"]>>;
};

/** Release (authorised reassignment step): only for a project the actor may see. */
export const releaseReservation: LocApi["releaseReservation"] = async (actor, id) => {
  requirePermission(actor, "stock.reserve");
  const orgId = actor.organizationId;
  const snap = await ref(orgId, COL.stockReservations, id).get();
  if (!snap.exists) throw new NotFoundError("Reservation");
  const project = await assertProjectVisibleFs(actor, snap.get("projectId"));
  await adminDb().runTransaction(async (tx) => {
    const fresh = await tx.get(ref(orgId, COL.stockReservations, id));
    if (fresh.get("status") !== "ACTIVE") throw new ConflictError("This reservation is no longer active.");
    const stock = new StockPosting(tx, orgId, actor.id, startOfToday());
    stock.release(id);
    await stock.prepare();
    stock.commit();
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "stock.reservation_released", entityType: "reservation", entityId: id, projectId: fresh.get("projectId"), summary: `Released reservation of ${dec.qty(openOf(fresh.data()!))} for ${project.code}` });
  });
  return { count: 1 } as Awaited<ReturnType<LocApi["releaseReservation"]>>;
};

export const listReservations: LocApi["listReservations"] = async (actor, opts = {}) => {
  requirePermission(actor, "items.view");
  const orgId = actor.organizationId;
  let q = col(orgId, COL.stockReservations).where("status", "==", opts.status ?? "ACTIVE");
  if (opts.projectId) q = q.where("projectId", "==", opts.projectId);
  const [snap, visible, projects, names, locs, users] = await Promise.all([q.orderBy("createdAt", "desc").limit(500).get(), requiredScopeFilter(actor), projectsById(orgId), itemBrandsById(orgId), locationsById(orgId), usersById(orgId)]);
  return snap.docs
    .map((d) => ({ ...d.data(), id: d.id }) as DocumentData & { id: string })
    .filter((r) => visible(r.projectId))
    .map((r) => {
      const p = projects.get(r.projectId)!;
      const ib = names.get(r.itemBrandId);
      return {
        id: r.id,
        project: { id: p.id, code: p.code, name: p.name },
        location: locs.get(r.locationId)?.name ?? "—",
        item: { id: ib?.item.id ?? "", code: ib?.item.code ?? "", name: ib?.item.name ?? "Item", unit: ib?.item.unit ?? "" },
        brand: ib?.brand.name ?? "",
        quantity: dec.qty(r.quantity),
        issuedQty: dec.qty(r.issuedQty),
        open: dec.qty(openOf(r)),
        status: r.status,
        notes: r.notes ?? null,
        createdBy: users.get(r.createdById)?.fullName ?? "—",
        createdAt: toDateReq(r.createdAt).toISOString(),
      };
    });
};

/**
 * planning/reservation-breakdown.stockBreakdown on Firestore: warehouse on hand, reserved for THIS
 * project (with its Sales Orders), reserved for other projects (by project and order — subject to
 * access: projects the actor cannot see are grouped as "Other projects"), and what is really free.
 */
export async function stockBreakdown(actor: Actor, opts: { itemBrandId: string; projectId?: string | null }) {
  if (!canAny(actor, "items.view", "mrp.view")) throw new ForbiddenError();
  const orgId = actor.organizationId;
  const [balances, names, locs, projects, resSnap, soSnap] = await Promise.all([
    balancesFor(null, orgId, [opts.itemBrandId]),
    itemBrandsById(orgId),
    locationsById(orgId),
    projectsById(orgId),
    col(orgId, COL.stockReservations).where("itemBrandId", "==", opts.itemBrandId).where("status", "==", "ACTIVE").get(),
    col(orgId, COL.salesOrders).where("materialItemBrandIds", "array-contains", opts.itemBrandId).get(),
  ]);
  const ib = names.get(opts.itemBrandId);
  const typeOf = (l: string) => locs.get(l)?.type;
  const wh = balances.filter((b) => typeOf(b.locationId) === "WAREHOUSE").reduce((a, b) => a + (b.onHand ?? 0), 0);
  const site = balances.filter((b) => typeOf(b.locationId) === "SITE").reduce((a, b) => a + (b.onHand ?? 0), 0);
  const ordersByProject = new Map<string, Set<string>>();
  for (const so of soSnap.docs) {
    if (!(CONFIRMED_SO as readonly string[]).includes(so.get("status"))) continue;
    const set = ordersByProject.get(so.get("projectId")) ?? new Set<string>();
    set.add(so.get("number"));
    ordersByProject.set(so.get("projectId"), set);
  }
  const byProject = new Map<string, number>();
  for (const r of resSnap.docs) if (typeOf(r.get("locationId")) === "WAREHOUSE") byProject.set(r.get("projectId"), (byProject.get(r.get("projectId")) ?? 0) + openOf(r.data()));
  const rows = [...byProject.entries()].map(([projectId, qty]) => {
    const p = projects.get(projectId);
    const visible = !!p && projectVisible(actor, p);
    return { projectId, code: visible ? p!.code : "Other project", name: visible ? p!.name : "Not visible to you", quantity: dec.qty(qty), salesOrders: visible ? [...(ordersByProject.get(projectId) ?? [])].sort() : [] };
  });
  const mine = rows.find((r) => r.projectId === opts.projectId) ?? null;
  const others = rows.filter((r) => r.projectId !== opts.projectId && enc.qty(r.quantity) > 0).sort((a, b) => a.code.localeCompare(b.code));
  const reservedAll = [...byProject.values()].reduce((a, b) => a + b, 0);
  // Per warehouse: what this project can take from it (its own reservation there + unreserved stock).
  const whRes = new Map<string, { mine: number; others: number }>();
  for (const r of resSnap.docs) {
    const loc = r.get("locationId") as string;
    if (typeOf(loc) !== "WAREHOUSE") continue;
    const e = whRes.get(loc) ?? { mine: 0, others: 0 };
    if (r.get("projectId") === opts.projectId) e.mine += openOf(r.data());
    else e.others += openOf(r.data());
    whRes.set(loc, e);
  }
  const byWarehouse = balances
    .filter((b) => typeOf(b.locationId) === "WAREHOUSE" && (b.onHand ?? 0) > 0)
    .map((b) => {
      const e = whRes.get(b.locationId) ?? { mine: 0, others: 0 };
      const free = Math.max(0, (b.onHand ?? 0) - e.mine - e.others);
      const mine = Math.min(e.mine, b.onHand ?? 0);
      return { locationId: b.locationId as string, name: locs.get(b.locationId)?.name ?? "Warehouse", onHand: dec.qty(b.onHand ?? 0), reservedForThisProject: dec.qty(mine), reservedForOthers: dec.qty(e.others), free: dec.qty(free), usableForThisProject: dec.qty(mine + free) };
    })
    .sort((a, b) => Number(b.usableForThisProject) - Number(a.usableForThisProject));
  return {
    byWarehouse,
    item: ib?.label ?? "Item",
    unit: ib?.item.unit ?? "",
    warehouseOnHand: dec.qty(wh),
    atSites: dec.qty(site),
    reservedForThisProject: mine ? { quantity: mine.quantity, salesOrders: mine.salesOrders } : { quantity: "0", salesOrders: [] as string[] },
    reservedForOthers: others.map((o) => ({ ...o, projectId: projects.get(o.projectId) && projectVisible(actor, projects.get(o.projectId)!) ? o.projectId : "" })),
    reservedForOthersTotal: dec.qty(others.reduce((a, r) => a + enc.qty(r.quantity), 0)),
    free: dec.qty(Math.max(0, wh - reservedAll)),
  };
}
