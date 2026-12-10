import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, zodFieldErrors } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { projectVisible, projectsById, usersById } from "@/lib/firebase/masters";
import { dec } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { allocateCode, auditTx, by, claimUnique, col, has, listAll, loadAll, lower, newId, nowTs, paginate, ref, releaseUnique, str, toDateReq, touch, uniqueRef, type SortDir } from "@/lib/firebase/store";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";
import { parseInput, requirePermission as requireCommercialPermission } from "@/modules/commercial/core";
import { SYSTEM_LOCATIONS } from "./engine.shared";
import type { Api as LocApi } from "./locations.types";
import { locationSchema } from "./locations.shared";
import type { Api } from "./service.types";
import { inventoryCapabilities } from "./service.shared";
import { itemStockFs, postOpeningStock, siteQtyByItemBrand } from "./stock.fs";
import { movementDateError } from "./rules";
import { startOfToday } from "@/modules/tasks/rules";
import { toDbDate } from "@/lib/validations/common";
import { brandInputSchema, brandListQuerySchema, itemInputSchema, itemListQuerySchema, ledgerQuerySchema, linkBrandSchema } from "./validation";

/**
 * Item / brand / item-brand / category and location masters on Firestore.
 *
 *  - `items` (category is a field, as on PostgreSQL), `brands`, `itemBrands` (one doc per
 *    item–brand pair — an item can carry many brands; `uniques` guard per pair).
 *  - Case-insensitive duplicate prevention: item codes and brand names via `uniques` guards.
 *  - Stock quantities, the ledger and opening stock come from the stock engine (engine.fs.ts /
 *    stock.fs.ts, Batch 3); opening stock on a brand link is owner-only.
 */

type Doc = DocumentData & { id: string };
const ITEM_CODE = "item_code";
const BRAND_NAME = "brand_name";
const ITEM_BRAND = "item_brand";
const LOCATION_CODE = "location_code";
const LOCATION_PROJECT = "location_project";

function requirePermission(actor: Actor, permission: PermissionKey) {
  if (!can(actor, permission)) throw new ForbiddenError();
}
function parse<T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } }, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new ValidationError("Please correct the highlighted fields.", zodFieldErrors(r.error.issues));
  return r.data;
}
const qty = (v: unknown) => dec.qty(v ?? 0);
const itemCodeTaken = () => new ConflictError("An item with this code already exists.", { code: "This item code is already in use." });
const brandClash = () => new ConflictError("A brand with this name already exists.", { name: "A brand with this name already exists." });

/** Prisma `Item` row shape. */
function itemRow(d: Doc) {
  return {
    id: d.id,
    organizationId: d.organizationId as string,
    code: d.code as string,
    name: d.name as string,
    category: str(d.category),
    unit: d.unit as string,
    description: str(d.description),
    hsnCode: str(d.hsnCode),
    gstRate: d.gstRate === null || d.gstRate === undefined || d.gstRate === "" ? null : String(d.gstRate),
    status: d.status as "ACTIVE" | "INACTIVE",
    createdById: str(d.createdById),
    createdAt: toDateReq(d.createdAt),
    updatedAt: toDateReq(d.updatedAt),
  };
}
function brandRow(d: Doc) {
  return { id: d.id, organizationId: d.organizationId as string, code: d.code as string, name: d.name as string, description: str(d.description), status: d.status as "ACTIVE" | "INACTIVE", createdById: str(d.createdById), createdAt: toDateReq(d.createdAt), updatedAt: toDateReq(d.updatedAt) };
}

// ─────────────────────────────── Items ───────────────────────────────

export const listItems: Api["listItems"] = async (actor, rawQuery) => {
  requirePermission(actor, "items.view");
  const query = itemListQuerySchema.parse(rawQuery ?? {});
  const [items, brands, links, siteQty] = await Promise.all([listAll(actor.organizationId, COL.items), loadAll(actor.organizationId, COL.brands), listAll(actor.organizationId, COL.itemBrands), siteQtyByItemBrand(actor.organizationId)]);
  const linksByItem = new Map<string, Doc[]>();
  for (const l of links) linksByItem.set(l.itemId, [...(linksByItem.get(l.itemId) ?? []), l]);
  let rows = items;
  if (query.status) rows = rows.filter((i) => i.status === query.status);
  if (query.category) rows = rows.filter((i) => lower(i.category) === lower(query.category));
  if (query.q) {
    const q = query.q;
    rows = rows.filter((i) => has(i.name, q) || has(i.code, q) || has(i.category, q) || (linksByItem.get(i.id) ?? []).some((l) => has(brands.get(l.brandId)?.name, q)));
  }
  rows.sort(by<Doc>((i) => (query.sort === "createdAt" ? toDateReq(i.createdAt) : query.sort === "name" ? lower(i.name) : (i[query.sort] ?? null)), query.dir as SortDir, (i) => i.id));
  return {
    total: rows.length,
    rows: paginate(rows, query.page, query.pageSize).map((i) => {
      const l = linksByItem.get(i.id) ?? [];
      // Warehouse stock only: site-store stock is shown on its project.
      const units = l.reduce((n, x) => n + Number(x.currentQty ?? 0) - (siteQty.get(x.id) ?? 0), 0);
      return { id: i.id, code: i.code, name: i.name, category: str(i.category), unit: i.unit, description: str(i.description), status: i.status, brandCount: l.length, totalStock: qty(units) };
    }),
    page: query.page,
    pageSize: query.pageSize,
    query,
  } as Awaited<ReturnType<Api["listItems"]>>;
};

export const listItemCategories: Api["listItemCategories"] = async (actor) => {
  requirePermission(actor, "items.view");
  const items = await listAll(actor.organizationId, COL.items);
  return [...new Set(items.map((i) => str(i.category)).filter((c): c is string => !!c))].sort((a, b) => a.localeCompare(b));
};

export const getItem: Api["getItem"] = async (actor, id, rawLedgerQuery = {}) => {
  requirePermission(actor, "items.view");
  const [items, brands, links, users] = await Promise.all([loadAll(actor.organizationId, COL.items), loadAll(actor.organizationId, COL.brands), listAll(actor.organizationId, COL.itemBrands), usersById(actor.organizationId)]);
  const i = items.get(id);
  if (!i) throw new NotFoundError("Item");
  const lq = ledgerQuerySchema.parse(rawLedgerQuery ?? {});
  const creator = i.createdById ? users.get(i.createdById) : undefined;
  const mine = links.filter((l) => l.itemId === id && brands.has(l.brandId));
  const stock = await itemStockFs(actor.organizationId, id, mine.map((l) => l.id), { brandId: lq.brandId, type: lq.type, from: lq.from, to: lq.to, page: lq.page, pageSize: lq.pageSize });
  const empty = { opening: "0", inward: "0", outward: "0", closing: "0" };
  const positions = mine
    .map((l) => {
      const b = brands.get(l.brandId)!;
      return { id: l.id, brand: { id: b.id, code: b.code, name: b.name, status: b.status }, currentQty: qty(Number(l.currentQty ?? 0) - (stock.siteQty.get(l.id) ?? 0)), transactionCount: stock.txCount.get(l.id) ?? 0, ...(stock.sums.get(l.id) ?? empty) };
    })
    .sort((a, b) => a.brand.name.localeCompare(b.brand.name));
  return {
    item: { ...itemRow(i), createdBy: creator ? { fullName: creator.fullName } : null, images: ((i.images ?? []) as { id: string; path: string }[]).map((x) => ({ id: x.id, path: x.path })) },
    positions,
    ledger: { ...stock.ledger, page: lq.page, pageSize: lq.pageSize },
    capabilities: inventoryCapabilities(actor),
  } as unknown as Awaited<ReturnType<Api["getItem"]>>;
};

export const createItem: Api["createItem"] = async (actor, input) => {
  requirePermission(actor, "items.manage");
  const data = parse(itemInputSchema, input);
  const id = newId();
  const now = nowTs();
  const code = await adminDb().runTransaction(async (tx) => {
    let code = data.code;
    let commitCode: () => void;
    if (code) {
      commitCode = await claimUnique(tx, actor.organizationId, ITEM_CODE, code, id, itemCodeTaken);
    } else {
      // Generated codes skip any number a manually entered code already uses (counter read last).
      const counter = await tx.get(ref(actor.organizationId, COL.counters, "CODE_ITEM__ALL"));
      let n = (counter.get("value") as number | undefined) ?? 0;
      for (let i = 0; i < 50 && !code; i++) {
        n += 1;
        const candidate = `ITM-${String(n).padStart(4, "0")}`;
        if (!(await tx.get(uniqueRef(actor.organizationId, ITEM_CODE, candidate))).exists) code = candidate;
      }
      if (!code) throw new ConflictError("Could not allocate an item code. Enter one manually.");
      const finalCode = code;
      commitCode = () => {
        tx.set(ref(actor.organizationId, COL.counters, "CODE_ITEM__ALL"), { kind: "code", scope: "ITEM", value: n, updatedAt: now }, { merge: true });
        tx.set(uniqueRef(actor.organizationId, ITEM_CODE, finalCode), { kind: ITEM_CODE, ownerId: id, createdAt: now });
      };
    }
    commitCode();
    tx.create(ref(actor.organizationId, COL.items, id), { organizationId: actor.organizationId, code, name: data.name, nameLower: lower(data.name), category: data.category, unit: data.unit, description: data.description, hsnCode: data.hsnCode, gstRate: data.gstRate, status: data.status, images: [], createdById: actor.id, createdAt: now, updatedAt: now });
    touch(tx, actor.organizationId, COL.items);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "item.created", entityType: "item", entityId: id, summary: `Created item ${code} – ${data.name}` });
    return code;
  });
  return { ...itemRow({ id, organizationId: actor.organizationId, ...data, code, createdById: actor.id, createdAt: now, updatedAt: now }) } as unknown as Awaited<ReturnType<Api["createItem"]>>;
};

export const updateItem: Api["updateItem"] = async (actor, id, input) => {
  requirePermission(actor, "items.manage");
  const data = parse(itemInputSchema, input);
  const r = ref(actor.organizationId, COL.items, id);
  const row = await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(r);
    if (!snap.exists) throw new NotFoundError("Item");
    const before = snap.data()!;
    const code = data.code ?? (before.code as string);
    if (code !== before.code) {
      const commit = await claimUnique(tx, actor.organizationId, ITEM_CODE, code, id, itemCodeTaken);
      commit();
      releaseUnique(tx, actor.organizationId, ITEM_CODE, before.code);
    }
    const action = before.status !== data.status ? (data.status === "ACTIVE" ? "item.activated" : "item.deactivated") : "item.updated";
    const now = nowTs();
    tx.update(r, { code, name: data.name, nameLower: lower(data.name), category: data.category, unit: data.unit, description: data.description, hsnCode: data.hsnCode, gstRate: data.gstRate, status: data.status, updatedAt: now });
    touch(tx, actor.organizationId, COL.items);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action, entityType: "item", entityId: id, summary: `Updated item ${code}` });
    return itemRow({ ...before, ...data, code, id, updatedAt: now });
  });
  return row as unknown as Awaited<ReturnType<Api["updateItem"]>>;
};

export const setItemStatus: Api["setItemStatus"] = async (actor, id, status) => {
  requirePermission(actor, "items.manage");
  const r = ref(actor.organizationId, COL.items, id);
  const row = await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(r);
    if (!snap.exists) throw new NotFoundError("Item");
    const before = snap.data()!;
    if (before.status === status) return itemRow({ ...before, id });
    const now = nowTs();
    tx.update(r, { status, updatedAt: now });
    touch(tx, actor.organizationId, COL.items);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: status === "ACTIVE" ? "item.activated" : "item.deactivated", entityType: "item", entityId: id, summary: `${status === "ACTIVE" ? "Activated" : "Deactivated"} item ${before.code}` });
    return itemRow({ ...before, id, status, updatedAt: now });
  });
  return row as unknown as Awaited<ReturnType<Api["setItemStatus"]>>;
};

// ─────────────────────────────── Brands ───────────────────────────────

export const listBrands: Api["listBrands"] = async (actor, rawQuery) => {
  requirePermission(actor, "items.view");
  const query = brandListQuerySchema.parse(rawQuery ?? {});
  const [brands, links] = await Promise.all([listAll(actor.organizationId, COL.brands), listAll(actor.organizationId, COL.itemBrands)]);
  const counts = new Map<string, number>();
  for (const l of links) counts.set(l.brandId, (counts.get(l.brandId) ?? 0) + 1);
  let rows = brands;
  if (query.status) rows = rows.filter((b) => b.status === query.status);
  if (query.q) rows = rows.filter((b) => has(b.name, query.q!) || has(b.code, query.q!));
  rows.sort(by<Doc>((b) => (query.sort === "createdAt" ? toDateReq(b.createdAt) : query.sort === "name" ? lower(b.name) : b.code), query.dir as SortDir, (b) => b.id));
  return {
    total: rows.length,
    rows: paginate(rows, query.page, query.pageSize).map((b) => ({ id: b.id, code: b.code, name: b.name, description: str(b.description), status: b.status, itemCount: counts.get(b.id) ?? 0 })),
    page: query.page,
    pageSize: query.pageSize,
    query,
  } as Awaited<ReturnType<Api["listBrands"]>>;
};

export const listBrandOptions: Api["listBrandOptions"] = async (actor) => {
  requirePermission(actor, "items.view");
  return (await listAll(actor.organizationId, COL.brands)).sort(by((b) => b.name as string, "asc")).map((b) => ({ id: b.id, code: b.code, name: b.name, status: b.status }));
};

export const createBrand: Api["createBrand"] = async (actor, input) => {
  requirePermission(actor, "items.manage");
  const data = parse(brandInputSchema, input);
  const id = newId();
  const now = nowTs();
  const code = await adminDb().runTransaction(async (tx) => {
    const claim = await claimUnique(tx, actor.organizationId, BRAND_NAME, data.name, id, brandClash);
    const code = await allocateCode(tx, actor.organizationId, "BRAND");
    claim();
    tx.create(ref(actor.organizationId, COL.brands, id), { organizationId: actor.organizationId, code, name: data.name, nameLower: lower(data.name), description: data.description, status: data.status, createdById: actor.id, createdAt: now, updatedAt: now });
    touch(tx, actor.organizationId, COL.brands);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "brand.created", entityType: "brand", entityId: id, summary: `Created brand ${code} – ${data.name}` });
    return code;
  });
  return brandRow({ id, organizationId: actor.organizationId, code, ...data, createdById: actor.id, createdAt: now, updatedAt: now }) as Awaited<ReturnType<Api["createBrand"]>>;
};

async function writeBrand(actor: Actor, id: string, data: { name: string; description: string | null; status: "ACTIVE" | "INACTIVE" }, action: (before: DocumentData) => string) {
  const r = ref(actor.organizationId, COL.brands, id);
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(r);
    if (!snap.exists) throw new NotFoundError("Brand");
    const before = snap.data()!;
    if (lower(before.name) !== lower(data.name)) {
      (await claimUnique(tx, actor.organizationId, BRAND_NAME, data.name, id, brandClash))();
      releaseUnique(tx, actor.organizationId, BRAND_NAME, before.name);
    }
    const now = nowTs();
    tx.update(r, { name: data.name, nameLower: lower(data.name), description: data.description, status: data.status, updatedAt: now });
    touch(tx, actor.organizationId, COL.brands);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: action(before), entityType: "brand", entityId: id, summary: `Updated brand ${before.code}` });
    return brandRow({ ...before, ...data, id, updatedAt: now });
  });
}

export const updateBrand: Api["updateBrand"] = async (actor, id, input) => {
  requirePermission(actor, "items.manage");
  const data = parse(brandInputSchema, input);
  return (await writeBrand(actor, id, data, (b) => (b.status !== data.status ? (data.status === "ACTIVE" ? "brand.activated" : "brand.deactivated") : "brand.updated"))) as Awaited<ReturnType<Api["updateBrand"]>>;
};

export const setBrandStatus: Api["setBrandStatus"] = async (actor, id, status) => {
  requirePermission(actor, "items.manage");
  const snap = await ref(actor.organizationId, COL.brands, id).get();
  if (!snap.exists) throw new NotFoundError("Brand");
  const before = snap.data()!;
  if (before.status === status) return brandRow({ ...before, id }) as Awaited<ReturnType<Api["setBrandStatus"]>>;
  return (await writeBrand(actor, id, { name: before.name, description: str(before.description), status }, () => (status === "ACTIVE" ? "brand.activated" : "brand.deactivated"))) as Awaited<ReturnType<Api["setBrandStatus"]>>;
};

// ───────────────────────── Item ↔ brand links ─────────────────────────

export const linkBrand: Api["linkBrand"] = async (actor, input) => {
  requirePermission(actor, "items.manage");
  const data = parse(linkBrandSchema, input);
  if (data.openingQty && !can(actor, "stock.adjust")) throw new ForbiddenError("Posting opening stock requires the Stock adjustments permission.");
  // Opening stock (owner only) is checked before linking so a bad date never leaves a half-done link.
  const today = startOfToday();
  const openingDate = data.openingQty ? (toDbDate(data.openingDate) ?? today) : null;
  if (openingDate) {
    const err = movementDateError(openingDate, today, null);
    if (err) throw new ValidationError(err, { openingDate: err });
  }
  const [itemSnap, brandSnap] = await adminDb().getAll(ref(actor.organizationId, COL.items, data.itemId), ref(actor.organizationId, COL.brands, data.brandId));
  if (!itemSnap.exists) throw new NotFoundError("Item");
  if (!brandSnap.exists) throw new NotFoundError("Brand");
  if (itemSnap.get("status") !== "ACTIVE") throw new ValidationError("Brands cannot be added to an inactive item.");
  if (brandSnap.get("status") !== "ACTIVE") throw new ValidationError("Inactive brands cannot be linked.", { brandId: "This brand is inactive." });
  const id = newId();
  const now = nowTs();
  await adminDb().runTransaction(async (tx) => {
    const claim = await claimUnique(tx, actor.organizationId, ITEM_BRAND, `${data.itemId}:${data.brandId}`, id, () => new ConflictError("This brand is already linked to the item.", { brandId: "Already linked to this item." }));
    claim();
    tx.create(ref(actor.organizationId, COL.itemBrands, id), { organizationId: actor.organizationId, itemId: data.itemId, brandId: data.brandId, currentQty: 0, reorderLevel: null, targetStock: null, lastPurchaseRate: null, preferredSupplierId: null, createdAt: now, updatedAt: now });
    touch(tx, actor.organizationId, COL.itemBrands);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "item.brand_linked", entityType: "item", entityId: data.itemId, summary: `Linked brand ${brandSnap.get("name")} to item ${itemSnap.get("code")}` });
  });
  // Opening stock through the stock engine (idempotency key `opening:<link>`, one per link).
  if (data.openingQty && openingDate) await postOpeningStock(actor, id, data.openingQty, openingDate);
  return { id, itemId: data.itemId, brandId: data.brandId, item: { code: itemSnap.get("code") }, brand: { name: brandSnap.get("name") } } as unknown as Awaited<ReturnType<Api["linkBrand"]>>;
};

export const unlinkBrand: Api["unlinkBrand"] = async (actor, itemBrandId) => {
  requirePermission(actor, "items.manage");
  const r = ref(actor.organizationId, COL.itemBrands, itemBrandId);
  await adminDb().runTransaction(async (tx) => {
    const link = await tx.get(r);
    if (!link.exists) throw new NotFoundError("Brand link");
    const [item, brand, movement] = await Promise.all([
      tx.get(ref(actor.organizationId, COL.items, link.get("itemId"))),
      tx.get(ref(actor.organizationId, COL.brands, link.get("brandId"))),
      tx.get(col(actor.organizationId, COL.stockMovements).where("itemBrandId", "==", itemBrandId).limit(1)),
    ]);
    // History is never deleted: a link with stock movements stays.
    if (!movement.empty) throw new ConflictError("This brand has stock history for the item and cannot be removed. Deactivate the brand instead.");
    releaseUnique(tx, actor.organizationId, ITEM_BRAND, `${link.get("itemId")}:${link.get("brandId")}`);
    tx.delete(r);
    touch(tx, actor.organizationId, COL.itemBrands);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "item.brand_unlinked", entityType: "item", entityId: link.get("itemId"), summary: `Removed brand ${brand.get("name")} from item ${item.get("code")}` });
  });
};

/** Stock position picker: see stock.fs.ts (the stock engine). */
export { listStockPositionOptions } from "./stock.fs";

// ─────────────────────────────── Locations ───────────────────────────────

const TYPE_ORDER = { WAREHOUSE: 0, SITE: 1, TRANSIT: 2, QUARANTINE: 3 } as const;

/** Creates the central warehouse, in-transit and quarantine locations once (idempotent, guarded by code). */
export async function ensureSystemLocationsFs(orgId: string): Promise<void> {
  const defs = Object.values(SYSTEM_LOCATIONS);
  const existing = await adminDb().getAll(...defs.map((d) => uniqueRef(orgId, LOCATION_CODE, d.code)));
  if (existing.every((s) => s.exists)) return;
  await adminDb().runTransaction(async (tx: Transaction) => {
    const guards = await tx.getAll(...defs.map((d) => uniqueRef(orgId, LOCATION_CODE, d.code)));
    const now = nowTs();
    let created = false;
    defs.forEach((d, i) => {
      if (guards[i]!.exists) return;
      const id = newId();
      tx.set(uniqueRef(orgId, LOCATION_CODE, d.code), { kind: LOCATION_CODE, ownerId: id, createdAt: now });
      tx.create(ref(orgId, COL.locations, id), { organizationId: orgId, code: d.code, name: d.name, type: d.type, projectId: null, address: null, isSystem: true, status: "ACTIVE", createdAt: now, updatedAt: now });
      created = true;
    });
    if (created) touch(tx, orgId, COL.locations);
  });
}

function locationRow(d: Doc) {
  return { id: d.id, organizationId: d.organizationId as string, code: d.code as string, name: d.name as string, type: d.type as keyof typeof TYPE_ORDER, projectId: str(d.projectId), address: str(d.address), isSystem: d.isSystem === true, status: d.status as "ACTIVE" | "INACTIVE", createdAt: toDateReq(d.createdAt), updatedAt: toDateReq(d.updatedAt) };
}
const sortLocations = (a: Doc, b: Doc) => TYPE_ORDER[a.type as keyof typeof TYPE_ORDER] - TYPE_ORDER[b.type as keyof typeof TYPE_ORDER] || String(a.name).localeCompare(String(b.name));

export const listLocationOptions: LocApi["listLocationOptions"] = async (actor) => {
  await ensureSystemLocationsFs(actor.organizationId);
  return (await listAll(actor.organizationId, COL.locations)).sort(sortLocations).map((l) => ({ id: l.id, code: l.code, name: l.name, type: l.type, projectId: str(l.projectId), status: l.status }));
};

export const listLocations: LocApi["listLocations"] = async (actor) => {
  requireCommercialPermission(actor, "items.view");
  await ensureSystemLocationsFs(actor.organizationId);
  const [locations, projects, balances] = await Promise.all([listAll(actor.organizationId, COL.locations), projectsById(actor.organizationId), col(actor.organizationId, COL.stockBalances).where("onHand", ">", 0).select("locationId").get()]);
  const positions = new Map<string, number>();
  for (const b of balances.docs) positions.set(b.get("locationId"), (positions.get(b.get("locationId")) ?? 0) + 1);
  return locations.sort(sortLocations).map((l) => {
    const p = l.projectId ? projects.get(l.projectId) : undefined;
    // positions = item–brands with stock > 0 at the location.
    return { ...locationRow(l), project: p ? { id: p.id, code: p.code, name: p.name } : null, positions: positions.get(l.id) ?? 0 };
  }) as Awaited<ReturnType<LocApi["listLocations"]>>;
};

export const createLocation: LocApi["createLocation"] = async (actor, input) => {
  requireCommercialPermission(actor, "locations.manage");
  const data = parseInput(locationSchema, input);
  if (data.type === "SITE") {
    if (!data.projectId) throw new ValidationError("A site store must belong to a project.", { projectId: "Choose the project." });
    const p = (await projectsById(actor.organizationId)).get(data.projectId);
    if (!p || !projectVisible(actor, p)) throw new NotFoundError("Project");
  }
  const id = newId();
  const now = nowTs();
  const row = await adminDb().runTransaction(async (tx) => {
    const claims: (() => void)[] = [];
    if (data.type === "SITE") claims.push(await claimUnique(tx, actor.organizationId, LOCATION_PROJECT, data.projectId!, id, () => new ConflictError("This project already has a site store.", { projectId: "Already has a site store." })));
    const code = await allocateCode(tx, actor.organizationId, "LOCATION");
    claims.forEach((c) => c());
    tx.set(uniqueRef(actor.organizationId, LOCATION_CODE, code), { kind: LOCATION_CODE, ownerId: id, createdAt: now });
    const doc = { organizationId: actor.organizationId, code, name: data.name, type: data.type, projectId: data.type === "SITE" ? data.projectId : null, address: data.address, isSystem: false, status: data.status, createdAt: now, updatedAt: now };
    tx.create(ref(actor.organizationId, COL.locations, id), doc);
    touch(tx, actor.organizationId, COL.locations);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "location.created", entityType: "location", entityId: id, projectId: doc.projectId, summary: `Created ${data.type.toLowerCase()} location ${code} – ${data.name}` });
    return locationRow({ ...doc, id });
  });
  return row as Awaited<ReturnType<LocApi["createLocation"]>>;
};

export const updateLocation: LocApi["updateLocation"] = async (actor, id, input) => {
  requireCommercialPermission(actor, "locations.manage");
  const data = parseInput(locationSchema.pick({ name: true, address: true, status: true }), input);
  const r = ref(actor.organizationId, COL.locations, id);
  const row = await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(r);
    if (!snap.exists) throw new NotFoundError("Location");
    const loc = snap.data()!;
    if (loc.isSystem && data.status === "INACTIVE") throw new ValidationError("System locations cannot be deactivated.");
    if (data.status === "INACTIVE" && !(await tx.get(col(actor.organizationId, COL.stockBalances).where("locationId", "==", id).where("onHand", ">", 0).limit(1))).empty) throw new ValidationError("Move or issue the remaining stock before deactivating this location.");
    const now = nowTs();
    tx.update(r, { ...data, updatedAt: now });
    touch(tx, actor.organizationId, COL.locations);
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "location.updated", entityType: "location", entityId: id, projectId: str(loc.projectId), summary: `Updated location ${loc.code} – ${data.name}` });
    return locationRow({ ...loc, ...data, id, updatedAt: now });
  });
  return row as Awaited<ReturnType<LocApi["updateLocation"]>>;
};
