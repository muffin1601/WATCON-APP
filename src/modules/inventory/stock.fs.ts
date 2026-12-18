import "server-only";
import { z } from "zod";
import type { DocumentData, Query } from "firebase-admin/firestore";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { archiveAttachment, storeAttachment } from "@/lib/firebase/attachments";
import { usersById } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, ref, toDateReq } from "@/lib/firebase/store";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";
import { dateString, optionalText, toDbDate, uuid } from "@/lib/validations/common";
import { parseInput } from "@/modules/commercial/core";
import { assertProjectUsableFs, dec, enc, ensureSiteLocationFs, itemBrandsById, locationsById, prepareDeliveryRefresh, projectRefs, scopeFilter, systemLocationsFs } from "@/modules/commercial/core.fs";
import { startOfToday } from "@/modules/tasks/rules";
import { DuplicatePostingError, StockPosting, movementIdFor, reversalMove } from "./engine.fs";
import type { Api as LocApi } from "./locations.types";
import { directionFor, movementDateError, summarize, type LedgerEntry, type StockSummary } from "./rules";
import type { Api } from "./service.types";
import { ledgerQuerySchema, movementSchema, quantity, stockQuerySchema } from "./validation";

/**
 * Stock services on Firestore (same contracts as service.pg.ts / locations.pg.ts): manual stock
 * changes (owner only, reason + evidence), stock summary, ledger, balances, consumption, reversals,
 * item–brand pickers. Every change goes through the stock engine (engine.fs.ts).
 *
 * Query strategy: ledger reads use ONE equality filter (item, item–brand, location, project or
 * source) and filter / sort / paginate the rest in memory — no composite index per filter
 * combination. Re-evaluate (cursor pagination + composite indexes) past ~20,000 movements per org.
 */

function requirePermission(actor: Actor, permission: PermissionKey) {
  if (!can(actor, permission)) throw new ForbiddenError();
}
type Mv = DocumentData & { id: string };
const chunks = <T,>(xs: T[], n = 30) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const asDate = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** Movements matching one indexed equality filter; the caller filters further in memory. */
async function movementsWhere(orgId: string, f: { itemBrandIds?: string[]; itemId?: string; locationId?: string; projectId?: string; sourceType?: string; sourceId?: string }): Promise<Mv[]> {
  const base = col(orgId, COL.stockMovements);
  const run = async (q: Query) => (await q.get()).docs.map((d) => ({ ...d.data(), id: d.id }) as Mv);
  if (f.itemBrandIds) {
    if (!f.itemBrandIds.length) return [];
    return (await Promise.all(chunks(f.itemBrandIds).map((part) => run(base.where("itemBrandId", "in", part))))).flat();
  }
  if (f.sourceId) return run(base.where("sourceId", "==", f.sourceId));
  if (f.itemId) return run(base.where("itemId", "==", f.itemId));
  if (f.locationId) return run(base.where("locationId", "==", f.locationId));
  if (f.projectId) return run(base.where("projectId", "==", f.projectId));
  return run(base.limit(20000));
}

const byLedgerOrder = (a: Mv, b: Mv) => String(b.txnDate).localeCompare(String(a.txnDate)) || (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0) || b.id.localeCompare(a.id);

/** Movement docs → findLedger row shape (PostgreSQL repository). */
async function ledgerRows(orgId: string, rows: Mv[]) {
  const [names, locs, projects, users] = await Promise.all([itemBrandsById(orgId), locationsById(orgId), projectRefs(orgId), usersById(orgId)]);
  const revSnaps = rows.length ? await adminDb().getAll(...rows.map((r) => ref(orgId, COL.stockMovements, movementIdFor(orgId, `reversal:${r.id}`)))) : [];
  return rows.map((r, i) => {
    const ib = names.get(r.itemBrandId);
    const l = locs.get(r.locationId);
    const p = projects(r.projectId ?? null);
    return {
      id: r.id,
      code: r.code as string,
      type: r.type,
      direction: r.direction,
      quantity: dec.qty(r.quantity),
      balanceAfter: dec.qty(r.balanceAfter),
      txnDate: asDate(r.txnDate),
      reference: r.reference ?? null,
      remarks: r.remarks ?? null,
      reason: r.reason ?? null,
      createdAt: toDateReq(r.createdAt),
      sourceType: r.sourceType ?? null,
      sourceId: r.sourceId ?? null,
      item: { id: ib?.item.id ?? r.itemId, code: ib?.item.code ?? "", name: ib?.item.name ?? "Item", unit: ib?.item.unit ?? "" },
      brand: { id: ib?.brand.id ?? r.brandId, name: ib?.brand.name ?? "" },
      location: l ? { id: l.id, name: l.name } : { id: r.locationId, name: "—" },
      project: p ? { id: p.id, code: p.code } : null,
      reversedBy: revSnaps[i]?.exists ? { id: revSnaps[i]!.id } : null,
      createdBy: { fullName: users.get(r.createdById)?.fullName ?? "—" },
    };
  });
}

/** Project site stores. Inventory (warehouses) leaves them out; a project's own pages show them. */
async function siteLocationIds(orgId: string) {
  return new Set([...(await locationsById(orgId)).values()].filter((l) => l.type === "SITE").map((l) => l.id));
}

/** On hand at project site stores per item–brand (raw units). Warehouse stock = item–brand total − this. */
export async function siteQtyByItemBrand(orgId: string): Promise<Map<string, number>> {
  const [sites, snap] = await Promise.all([siteLocationIds(orgId), col(orgId, COL.stockBalances).where("onHand", ">", 0).get()]);
  const out = new Map<string, number>();
  for (const b of snap.docs) if (sites.has(b.get("locationId"))) out.set(b.get("itemBrandId"), (out.get(b.get("itemBrandId")) ?? 0) + (b.get("onHand") ?? 0));
  return out;
}

type LedgerFilter = { q?: string; itemId?: string; brandId?: string; type?: string; locationId?: string; projectId?: string; category?: string; excludeSites?: boolean; from: Date | null; to: Date | null };

export async function findLedgerFs(orgId: string, f: LedgerFilter, opts: { skip: number; take: number }) {
  const names = await itemBrandsById(orgId);
  const sites = f.excludeSites ? await siteLocationIds(orgId) : null;
  const all = await movementsWhere(orgId, { itemId: f.itemId, locationId: f.locationId, projectId: f.projectId });
  const from = f.from ? f.from.toISOString().slice(0, 10) : null;
  const to = f.to ? f.to.toISOString().slice(0, 10) : null;
  const ql = f.q?.toLowerCase();
  const rows = all
    .filter((m) => {
      const ib = names.get(m.itemBrandId);
      if (f.itemId && m.itemId !== f.itemId) return false;
      if (f.brandId && m.brandId !== f.brandId) return false;
      if (f.type && m.type !== f.type) return false;
      if (f.locationId && m.locationId !== f.locationId) return false;
      if (sites?.has(m.locationId)) return false;
      if (f.projectId && m.projectId !== f.projectId) return false;
      if (from && m.txnDate < from) return false;
      if (to && m.txnDate > to) return false;
      if (f.category && (ib?.item.category ?? "").toLowerCase() !== f.category.toLowerCase()) return false;
      if (ql && ![m.code, m.reference, ib?.item.name, ib?.item.code, ib?.brand.name].some((s) => String(s ?? "").toLowerCase().includes(ql))) return false;
      return true;
    })
    .sort(byLedgerOrder);
  return { total: rows.length, rows: await ledgerRows(orgId, rows.slice(opts.skip, opts.skip + opts.take)) };
}

/** S4 period summaries per item–brand from its ledger. */
export async function summariesFs(orgId: string, ibIds: string[], from: Date | null, to: Date | null, opts: { excludeSites?: boolean } = {}): Promise<Map<string, StockSummary>> {
  const [moves, sites] = await Promise.all([movementsWhere(orgId, { itemBrandIds: ibIds }), opts.excludeSites ? siteLocationIds(orgId) : null]);
  const grouped = new Map<string, LedgerEntry[]>();
  for (const m of moves) if (!sites?.has(m.locationId)) grouped.set(m.itemBrandId, [...(grouped.get(m.itemBrandId) ?? []), { type: m.type, direction: m.direction, quantity: dec.qty(m.quantity), txnDate: asDate(m.txnDate) }]);
  return new Map([...grouped].map(([ib, entries]) => [ib, summarize(entries, from, to)]));
}

const EMPTY: StockSummary = { opening: "0", inward: "0", outward: "0", closing: "0" };

// ─────────────────────────── service.pg contracts ───────────────────────────

export const getStockSummary: Api["getStockSummary"] = async (actor, rawQuery) => {
  requirePermission(actor, "items.view");
  const query = stockQuerySchema.parse(rawQuery ?? {});
  const orgId = actor.organizationId;
  const names = await itemBrandsById(orgId);
  const ql = query.q?.toLowerCase();
  const positions = [...names.values()]
    .filter((p) => (!query.itemId || p.itemId === query.itemId) && (!query.brandId || p.brandId === query.brandId) && (!query.category || (p.item.category ?? "").toLowerCase() === query.category.toLowerCase()) && (!ql || [p.item.name, p.item.code, p.brand.name].some((s) => s.toLowerCase().includes(ql))))
    .sort((a, b) => a.item.name.localeCompare(b.item.name) || a.brand.name.localeCompare(b.brand.name) || a.id.localeCompare(b.id));
  const page = positions.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
  // Inventory = warehouses only; site-store movements belong to their project.
  const sums = await summariesFs(orgId, page.map((p) => p.id), toDbDate(query.from), toDbDate(query.to), { excludeSites: true });
  return {
    total: positions.length,
    rows: page.map((p) => ({ id: p.id, item: { id: p.item.id, code: p.item.code, name: p.item.name, unit: p.item.unit, category: p.item.category, status: p.item.status }, brand: { id: p.brand.id, name: p.brand.name, status: p.brand.status }, currentQty: p.currentQty, ...(sums.get(p.id) ?? EMPTY) })),
    page: query.page,
    pageSize: query.pageSize,
    query,
  } as unknown as Awaited<ReturnType<Api["getStockSummary"]>>;
};

export const getLedger: Api["getLedger"] = async (actor, rawQuery) => {
  requirePermission(actor, "items.view");
  const query = ledgerQuerySchema.parse(rawQuery ?? {});
  const result = await findLedgerFs(actor.organizationId, { q: query.q, itemId: query.itemId, brandId: query.brandId, type: query.type, locationId: query.locationId, projectId: query.projectId, excludeSites: !query.locationId && !query.projectId, from: toDbDate(query.from), to: toDbDate(query.to) }, { skip: (query.page - 1) * query.pageSize, take: query.pageSize });
  return { ...result, page: query.page, pageSize: query.pageSize, query } as unknown as Awaited<ReturnType<Api["getLedger"]>>;
};

export const listStockPositionOptions: Api["listStockPositionOptions"] = async (actor) => {
  if (!can(actor, "stock.post") && !can(actor, "stock.adjust")) return [];
  const names = await itemBrandsById(actor.organizationId);
  return [...names.values()]
    .filter((p) => p.item.status === "ACTIVE" && p.brand.status === "ACTIVE")
    .sort((a, b) => a.item.name.localeCompare(b.item.name) || a.brand.name.localeCompare(b.brand.name))
    .map((p) => ({ id: p.id, itemCode: p.item.code, itemName: p.item.name, brandName: p.brand.name, unit: p.item.unit, currentQty: p.currentQty }));
};

function sameEntry(existing: DocumentData, m: { itemBrandId: string; type: string; direction: string; quantity: string; locationId: string }) {
  return existing.itemBrandId === m.itemBrandId && existing.type === m.type && existing.direction === m.direction && existing.quantity === enc.qty(m.quantity) && existing.locationId === m.locationId;
}
const txnView = (id: string, d: DocumentData) => ({ id, code: d.code as string, itemBrandId: d.itemBrandId as string, locationId: d.locationId as string, type: d.type, direction: d.direction, quantity: dec.qty(d.quantity), balanceAfter: dec.qty(d.balanceAfter), txnDate: asDate(d.txnDate) });

/**
 * Manual stock change (inward / outward / adjustment) — owner only (`stock.adjust`), always with a
 * reason AND an evidence file. The evidence is stored first under the movement's deterministic id
 * (same idempotency key → same file), then the movement posts; if posting fails the file is archived.
 * A repeated submit returns the original entry.
 */
export const postStockMovement: Api["postStockMovement"] = async (actor, input, evidence) => {
  const data = parseInput(movementSchema, input);
  requirePermission(actor, "stock.adjust");
  if (!evidence) throw new ValidationError("Attach evidence for this manual stock change (photo, count sheet or document).", { evidence: "Evidence file is required." });
  const orgId = actor.organizationId;
  const position = (await itemBrandsById(orgId)).get(data.itemBrandId);
  if (!position) throw new NotFoundError("Stock item");
  if (position.item.status !== "ACTIVE") throw new ValidationError("Stock cannot be posted for an inactive item.", { itemBrandId: "This item is inactive." });
  if (position.brand.status !== "ACTIVE") throw new ValidationError("Stock cannot be posted for an inactive brand.", { itemBrandId: "This brand is inactive." });
  const locationId = data.locationId ?? (await systemLocationsFs(orgId)).WAREHOUSE;
  const direction = directionFor(data.type, data.direction);
  const today = startOfToday();
  const txnDate = toDbDate(data.txnDate)!;
  const dateError = movementDateError(txnDate, today, null);
  if (dateError) throw new ValidationError(dateError, { txnDate: dateError });
  const id = movementIdFor(orgId, data.idempotencyKey);
  const prior = await ref(orgId, COL.stockMovements, id).get();
  const wanted = { itemBrandId: position.id, type: data.type, direction, quantity: data.quantity, locationId };
  if (prior.exists) {
    if (!sameEntry(prior.data()!, wanted)) throw new ConflictError("This submission was already used for a different stock entry. Reload the form and try again.");
    return { txn: txnView(id, prior.data()!), duplicate: true } as unknown as Awaited<ReturnType<Api["postStockMovement"]>>;
  }
  const locs = await locationsById(orgId);
  const file = await storeAttachment(actor, { entityType: "stock_txn", entityId: id, projectId: null, category: "OTHER", description: `Evidence: ${data.reason}`, fileName: evidence.fileName, bytes: evidence.bytes, idempotencyKey: `stock_${id}` });
  try {
    const posted = await adminDb().runTransaction(async (tx) => {
      const stock = new StockPosting(tx, orgId, actor.id, today);
      stock.move({ itemBrandId: position.id, locationId, type: data.type, direction, quantity: data.quantity, txnDate, reference: data.reference, remarks: data.remarks, reason: data.reason, idempotencyKey: data.idempotencyKey, sourceType: "manual" });
      await stock.prepare();
      // A manual entry at a project's site store can change what counts as delivered on its sales orders.
      const commitDelivery = await prepareDeliveryRefresh(tx, orgId, actor.id, [locs.get(locationId)?.projectId ?? null], stock.flows);
      const [m] = stock.commit();
      tx.update(ref(orgId, COL.attachments, file.id), { locked: true });
      commitDelivery();
      return m!;
    });
    return { txn: posted, duplicate: false } as unknown as Awaited<ReturnType<Api["postStockMovement"]>>;
  } catch (e) {
    if (e instanceof DuplicatePostingError) {
      if (!sameEntry(e.existing, wanted)) throw new ConflictError("This submission was already used for a different stock entry. Reload the form and try again.");
      return { txn: txnView(e.movementId, e.existing), duplicate: true } as unknown as Awaited<ReturnType<Api["postStockMovement"]>>;
    }
    await archiveAttachment(actor, file.id, "Stock entry was not posted").catch(() => undefined);
    throw e;
  }
};

/** Opening stock for a freshly linked brand (owner only) through the engine. */
export async function postOpeningStock(actor: Actor, itemBrandId: string, quantityStr: string, txnDate: Date) {
  const orgId = actor.organizationId;
  const locationId = (await systemLocationsFs(orgId)).WAREHOUSE;
  return adminDb().runTransaction(async (tx) => {
    const stock = new StockPosting(tx, orgId, actor.id, startOfToday());
    stock.move({ itemBrandId, locationId, type: "OPENING", direction: "IN", quantity: quantityStr, txnDate, reason: "Opening stock", idempotencyKey: `opening:${itemBrandId}`, sourceType: "manual" });
    await stock.prepare();
    return stock.commit()[0]!;
  });
}

/** Item page: positions with S4 sums + the item's ledger page. */
export async function itemStockFs(orgId: string, itemId: string, positionIds: string[], lq: { brandId?: string; type?: string; from?: string; to?: string; page: number; pageSize: number }) {
  // Warehouse-only, like Inventory: site-store stock and movements belong to their project.
  const [sums, ledger, counts, sites, siteQty] = await Promise.all([
    summariesFs(orgId, positionIds, null, null, { excludeSites: true }),
    findLedgerFs(orgId, { itemId, brandId: lq.brandId, type: lq.type, excludeSites: true, from: toDbDate(lq.from), to: toDbDate(lq.to) }, { skip: (lq.page - 1) * lq.pageSize, take: lq.pageSize }),
    movementsWhere(orgId, { itemId }),
    siteLocationIds(orgId),
    siteQtyByItemBrand(orgId),
  ]);
  const txCount = new Map<string, number>();
  for (const m of counts) if (!sites.has(m.locationId)) txCount.set(m.itemBrandId, (txCount.get(m.itemBrandId) ?? 0) + 1);
  return { sums, ledger, txCount, siteQty };
}

// ─────────────────────────── locations.pg contracts ───────────────────────────

const balanceQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  locationId: uuid.optional().catch(undefined),
  projectId: uuid.optional().catch(undefined),
  brandId: uuid.optional().catch(undefined),
  nonZero: z.enum(["1", "0"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).catch(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(200).catch(50).default(50),
});

export const listLocationBalances: LocApi["listLocationBalances"] = async (actor, raw) => {
  requirePermission(actor, "items.view");
  const q = balanceQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  let query: Query = col(orgId, COL.stockBalances);
  if (q.locationId) query = query.where("locationId", "==", q.locationId);
  else if (q.projectId) query = query.where("locationProjectId", "==", q.projectId);
  const [snap, names, locs] = await Promise.all([query.get(), itemBrandsById(orgId), locationsById(orgId)]);
  const ql = q.q?.toLowerCase();
  const rows = snap.docs
    .map((d) => ({ ...d.data(), id: d.id }) as DocumentData & { id: string })
    .filter((b) => {
      const ib = names.get(b.itemBrandId);
      if (!ib) return false;
      // "Project" means that project's site store — unless a location was chosen explicitly (e.g. a warehouse
      // picked while working inside the project): then the chosen location decides, never hide its stock.
      if (q.projectId && !q.locationId && locs.get(b.locationId)?.projectId !== q.projectId) return false;
      // Without a project or location filter this is the warehouse view: site stores are shown on their project.
      if (!q.projectId && !q.locationId && locs.get(b.locationId)?.type === "SITE") return false;
      if (q.brandId && ib.brandId !== q.brandId) return false;
      if (q.nonZero !== "0" && !((b.onHand ?? 0) > 0)) return false;
      if (ql && ![ib.item.name, ib.item.code, ib.brand.name].some((s) => s.toLowerCase().includes(ql))) return false;
      return true;
    })
    .map((b) => {
      const ib = names.get(b.itemBrandId)!;
      const l = locs.get(b.locationId);
      return { id: b.id, itemBrandId: b.itemBrandId as string, location: { id: b.locationId as string, name: l?.name ?? "—", type: l?.type ?? "WAREHOUSE" }, item: { id: ib.item.id, code: ib.item.code, name: ib.item.name, unit: ib.item.unit }, brand: { id: ib.brand.id, name: ib.brand.name }, onHand: dec.qty(b.onHand ?? 0), reserved: dec.qty(b.reserved ?? 0), available: dec.qty((b.onHand ?? 0) - (b.reserved ?? 0)) };
    })
    .sort((a, b) => a.location.name.localeCompare(b.location.name) || a.item.name.localeCompare(b.item.name) || a.id.localeCompare(b.id));
  return { total: rows.length, page: q.page, pageSize: q.pageSize, query: q, rows: rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize) } as unknown as Awaited<ReturnType<LocApi["listLocationBalances"]>>;
};

const consumeSchema = z.object({ projectId: uuid, itemBrandId: uuid, quantity, txnDate: dateString, remarks: optionalText("Remarks", 500), idempotencyKey: z.string().uuid() });

/** Material consumed / installed at a project site (OUT of the project's site store). */
export const recordConsumption: LocApi["recordConsumption"] = async (actor, input) => {
  requirePermission(actor, "stock.consume");
  const data = parseInput(consumeSchema, input);
  const orgId = actor.organizationId;
  const project = await assertProjectUsableFs(actor, data.projectId);
  const id = movementIdFor(orgId, data.idempotencyKey);
  const prior = await ref(orgId, COL.stockMovements, id).get();
  if (prior.exists) return { id, code: prior.get("code"), duplicate: true };
  const locationId = await ensureSiteLocationFs(orgId, data.projectId);
  try {
    return await adminDb().runTransaction(async (tx) => {
      const stock = new StockPosting(tx, orgId, actor.id, startOfToday());
      stock.move({ itemBrandId: data.itemBrandId, locationId, projectId: data.projectId, type: "CONSUMPTION", direction: "OUT", quantity: data.quantity, txnDate: toDbDate(data.txnDate)!, reference: project.code, remarks: data.remarks, idempotencyKey: data.idempotencyKey, sourceType: "project", sourceId: data.projectId });
      await stock.prepare();
      const [m] = stock.commit();
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "stock.consumed", entityType: "stock", entityId: m!.id, projectId: data.projectId, summary: `Recorded consumption of ${data.quantity} at ${project.code} site (${m!.code})` });
      return { id: m!.id, code: m!.code, duplicate: false };
    });
  } catch (e) {
    if (e instanceof DuplicatePostingError) return { id: e.movementId, code: e.existing.code as string, duplicate: true };
    throw e;
  }
};

const reverseSchema = z.object({ reason: z.string().trim().min(5, "Explain why this entry is reversed.").max(500) });

/** Correction of manual / consumption entries: an opposite entry, never an edit. Owner only. */
export const reverseStockEntry: LocApi["reverseStockEntry"] = async (actor, txnId, input) => {
  requirePermission(actor, "stock.adjust");
  const data = parseInput(reverseSchema, input);
  const orgId = actor.organizationId;
  const snap = await ref(orgId, COL.stockMovements, txnId).get();
  if (!snap.exists) throw new NotFoundError("Stock entry");
  const t = snap.data()!;
  if (t.sourceType && t.sourceType !== "manual" && t.sourceType !== "project") throw new ValidationError("This entry was posted by a document. Reverse or cancel the source document instead.");
  const locs = await locationsById(orgId);
  try {
    return await adminDb().runTransaction(async (tx) => {
      const orig = await tx.get(ref(orgId, COL.stockMovements, txnId));
      const stock = new StockPosting(tx, orgId, actor.id, startOfToday());
      stock.move(reversalMove({ id: txnId, data: orig.data()! }, data.reason, startOfToday()));
      await stock.prepare();
      const commitDelivery = await prepareDeliveryRefresh(tx, orgId, actor.id, [locs.get(t.locationId)?.projectId ?? null], stock.flows);
      const [m] = stock.commit();
      commitDelivery();
      return m!;
    });
  } catch (e) {
    if (e instanceof DuplicatePostingError) throw new ValidationError(`This entry was already reversed by ${e.existing.code}.`);
    throw e;
  }
};

export const itemBrandOptions: LocApi["itemBrandOptions"] = async (actor) => {
  const names = await itemBrandsById(actor.organizationId);
  return [...names.values()]
    .filter((p) => p.item.status === "ACTIVE" && p.brand.status === "ACTIVE")
    .sort((a, b) => a.item.name.localeCompare(b.item.name) || a.brand.name.localeCompare(b.brand.name))
    .map((p) => ({ id: p.id, itemId: p.itemId, itemCode: p.item.code, itemName: p.item.name, brandName: p.brand.name, unit: p.item.unit, currentQty: p.currentQty, hsnCode: p.item.hsnCode, gstRate: p.item.gstRate, lastRate: p.lastPurchaseRate ? String(Number(p.lastPurchaseRate)) : null, itemDescription: p.item.description }));
};

export const stockTxnAccess: LocApi["stockTxnAccess"] = async (actor, id) => {
  if (!can(actor, "items.view")) return null;
  const s = await ref(actor.organizationId, COL.stockMovements, id).get();
  if (!s.exists) return null;
  if (!(await scopeFilter(actor))(s.get("projectId"))) return null;
  return { projectId: s.get("projectId") ?? null, label: `stock entry ${s.get("code")}`, canView: true, canUpload: can(actor, "stock.adjust"), locked: true };
};
