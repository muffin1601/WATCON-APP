import "server-only";
import { FieldValue, type DocumentData, type Transaction } from "firebase-admin/firestore";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { projectManageable, projectVisible, projectsById, type ProjectRec } from "@/lib/firebase/masters";
import { dec, enc } from "@/lib/firebase/numbers";
import { COL, ids } from "@/lib/firebase/paths";
import { allocateCode, auditTx, claimUnique, col, loadAll, newId, nowTs, ref, str, touch, uniqueRef } from "@/lib/firebase/store";
import { fmtQty, qtyUnits } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { commercialSettingsFs } from "@/modules/settings/settings.fs";
import { ensureSystemLocationsFs } from "@/modules/inventory/masters.fs";
import { addressesOf, type PartyAddress } from "@/modules/parties/addresses";

/**
 * Shared Firestore building blocks for the Batch 3 commercial modules (sales, planning,
 * procurement, stores, inventory). Same rules as `commercial/core.ts`, evaluated on documents.
 *
 * DOCUMENT CONVENTION (the contract between modules — see DATA-MAPPING.md "Batch 3"):
 *   - Field names are the Prisma field names; lines are embedded arrays with their Prisma line
 *     fields (minus the parent FK) and a stable `id` (UUID).
 *   - Decimal → scaled integer: money ×100, qty ×1000, rate ×10⁴, pct ×100 (`enc` / `dec`).
 *   - @db.Date → "YYYY-MM-DD" string; DateTime → Timestamp; optional → null.
 *   - Every status change bumps `version` (optimistic concurrency, same as `transition()`).
 */

export type Doc = DocumentData & { id: string };

// ─────────────────────────── Projects & scopes ───────────────────────────

export type ProjectLite = { id: string; code: string; name: string; archivedAt: Date | null; siteAddress: string | null };
const lite = (p: ProjectRec): ProjectLite => ({ id: p.id, code: p.code, name: p.name, archivedAt: p.archivedAt, siteAddress: p.siteAddress || null });

/** commercial/core.assertProjectVisible — NotFound (never reveals existence) unless visible. */
export async function assertProjectVisibleFs(actor: Actor, projectId: string): Promise<ProjectLite> {
  const p = (await projectsById(actor.organizationId)).get(projectId);
  if (!p || !projectVisible(actor, p)) throw new NotFoundError("Project");
  return lite(p);
}

/** commercial/core.assertProjectUsable — visible + member / manager (or view_all) + not archived. */
export async function assertProjectUsableFs(actor: Actor, projectId: string): Promise<ProjectLite> {
  const p = (await projectsById(actor.organizationId)).get(projectId);
  if (!p || !projectVisible(actor, p)) throw new NotFoundError("Project");
  if (!projectManageable(actor, p)) throw new ForbiddenError("You are not a member of this project, so you cannot raise documents for it.");
  if (p.archivedAt) throw new ValidationError("This project is archived. Restore it before adding commercial records.");
  return lite(p);
}

/**
 * projectScoped(actor): records without a project are visible to every holder of the module's
 * view permission; project records only when the project is visible to the actor.
 */
export async function scopeFilter(actor: Actor): Promise<(projectId: string | null | undefined) => boolean> {
  if (can(actor, "projects.view_all")) return () => true;
  const projects = await projectsById(actor.organizationId);
  return (projectId) => {
    if (!projectId) return true;
    const p = projects.get(projectId);
    return !!p && projectVisible(actor, p);
  };
}

/** projectRequiredScoped(actor): the record's project must be visible (records without a project are not). */
export async function requiredScopeFilter(actor: Actor): Promise<(projectId: string | null | undefined) => boolean> {
  const any = await scopeFilter(actor);
  return (projectId) => !!projectId && any(projectId);
}

/** {id, code, name} of a project for page shapes (null-safe). */
export async function projectRefs(orgId: string) {
  const projects = await projectsById(orgId);
  return (id: string | null | undefined) => {
    const p = id ? projects.get(id) : undefined;
    return p ? { id: p.id, code: p.code, name: p.name, siteAddress: p.siteAddress || null } : null;
  };
}

// ─────────────────────────── Masters (cached views) ───────────────────────────

export const getCommercialSettingsFs = commercialSettingsFs;

export type PartyView = { id: string; code: string; name: string; isClient: boolean; isSupplier: boolean; status: string; gstin: string | null; stateCode: string | null; address: string | null; city: string | null; phone: string | null; email: string | null; whatsappNumber: string | null; paymentTermsDays: number | null; legalName: string | null; pincode: string | null; contactPerson: string | null; addresses: PartyAddress[] };

export async function partiesById(orgId: string): Promise<Map<string, PartyView>> {
  const all = await loadAll(orgId, COL.parties);
  return new Map(
    [...all.values()].map((d) => [
      d.id,
      { id: d.id, code: d.code, name: d.name, isClient: d.isClient === true, isSupplier: d.isSupplier === true, status: d.status ?? "ACTIVE", gstin: str(d.gstin), stateCode: str(d.stateCode), address: str(d.address), city: str(d.city), phone: str(d.phone), email: str(d.email), whatsappNumber: str(d.whatsappNumber), paymentTermsDays: typeof d.paymentTermsDays === "number" ? d.paymentTermsDays : null, legalName: str(d.legalName), pincode: str(d.pincode), contactPerson: str(d.contactPerson), addresses: addressesOf(d.addresses) },
    ]),
  );
}

export type ItemBrandView = {
  id: string;
  itemId: string;
  brandId: string;
  item: { id: string; code: string; name: string; unit: string; hsnCode: string | null; gstRate: string | null; status: string; category: string | null; image: string | null; description: string | null };
  brand: { id: string; name: string; status: string };
  /** "Item – Brand" */
  label: string;
  currentQty: string;
  reorderLevel: string | null;
  targetStock: string | null;
  lastPurchaseRate: string | null;
  preferredSupplierId: string | null;
};

/** Item–brand positions with their item and brand (cached masters; 1 read when unchanged). */
export async function itemBrandsById(orgId: string): Promise<Map<string, ItemBrandView>> {
  const [items, brands, links] = await Promise.all([loadAll(orgId, COL.items), loadAll(orgId, COL.brands), loadAll(orgId, COL.itemBrands)]);
  const out = new Map<string, ItemBrandView>();
  for (const l of links.values()) {
    const i = items.get(l.itemId);
    const b = brands.get(l.brandId);
    if (!i || !b) continue;
    const images = (i.images ?? []) as { path: string }[];
    out.set(l.id, {
      id: l.id,
      itemId: i.id,
      brandId: b.id,
      item: { id: i.id, code: i.code, name: i.name, unit: i.unit, hsnCode: str(i.hsnCode), gstRate: typeof i.gstRate === "number" ? String(Number(dec.pct(i.gstRate))) : null, status: i.status, category: str(i.category), image: images[0]?.path ?? null, description: str(i.description) },
      brand: { id: b.id, name: b.name, status: b.status },
      label: `${i.name} – ${b.name}`,
      currentQty: dec.qty(l.currentQty ?? 0),
      reorderLevel: typeof l.reorderLevel === "number" ? dec.qty(l.reorderLevel) : null,
      targetStock: typeof l.targetStock === "number" ? dec.qty(l.targetStock) : null,
      lastPurchaseRate: typeof l.lastPurchaseRate === "number" ? dec.rate(l.lastPurchaseRate) : null,
      preferredSupplierId: str(l.preferredSupplierId),
    });
  }
  return out;
}

export type LocationView = { id: string; code: string; name: string; type: "WAREHOUSE" | "SITE" | "TRANSIT" | "QUARANTINE"; projectId: string | null; status: "ACTIVE" | "INACTIVE"; isSystem: boolean; address: string | null };

export async function locationsById(orgId: string): Promise<Map<string, LocationView>> {
  const all = await loadAll(orgId, COL.locations);
  return new Map([...all.values()].map((l) => [l.id, { id: l.id, code: l.code, name: l.name, type: l.type, projectId: str(l.projectId), status: l.status === "INACTIVE" ? "INACTIVE" : "ACTIVE", isSystem: l.isSystem === true, address: str(l.address) }]));
}

/** System location ids (WH-MAIN, TRANSIT, QC-HOLD), created once if missing (own small transaction). */
export async function systemLocationsFs(orgId: string): Promise<{ WAREHOUSE: string; TRANSIT: string; QUARANTINE: string; DIRECT: string }> {
  await ensureSystemLocationsFs(orgId);
  const locs = [...(await locationsById(orgId)).values()];
  const byCode = (c: string) => {
    const l = locs.find((x) => x.code === c);
    if (!l) throw new Error(`System location ${c} missing`);
    return l.id;
  };
  return { WAREHOUSE: byCode("WH-MAIN"), TRANSIT: byCode("TRANSIT"), QUARANTINE: byCode("QC-HOLD"), DIRECT: byCode("DIRECT") };
}

/**
 * The project's site store, created on first use (one per project, guarded by the
 * `location_project` unique). Runs its OWN short transaction before the caller's business
 * transaction — creating an empty location master early is harmless and idempotent.
 */
export async function ensureSiteLocationFs(orgId: string, projectId: string): Promise<string> {
  const existing = [...(await locationsById(orgId)).values()].find((l) => l.type === "SITE" && l.projectId === projectId);
  if (existing) return existing.id;
  const project = (await projectsById(orgId)).get(projectId);
  if (!project) throw new NotFoundError("Project");
  const id = newId();
  return adminDb().runTransaction(async (tx) => {
    const guard = await tx.get(uniqueRef(orgId, "location_project", projectId));
    if (guard.exists) return guard.get("ownerId") as string;
    const code = `SITE-${project.code}`;
    const codeGuard = await tx.get(uniqueRef(orgId, "location_code", code));
    const finalCode = codeGuard.exists ? await allocateCode(tx, orgId, "LOCATION") : code;
    const now = nowTs();
    tx.set(uniqueRef(orgId, "location_project", projectId), { kind: "location_project", ownerId: id, createdAt: now });
    tx.set(uniqueRef(orgId, "location_code", finalCode), { kind: "location_code", ownerId: id, createdAt: now });
    tx.create(ref(orgId, COL.locations, id), { organizationId: orgId, code: finalCode, name: `${project.name} (site)`, type: "SITE", projectId, address: project.siteAddress || null, isSystem: false, status: "ACTIVE", createdAt: now, updatedAt: now });
    touch(tx, orgId, COL.locations);
    return id;
  });
}

// ─────────────────────────── Status / version guard ───────────────────────────

/**
 * Firestore `transition()`: the document read IN THIS TRANSACTION must still be in one of `from`
 * and (when given) at `version`. Two people approving / posting the same document at once: the
 * transaction lock makes one of them see the other's change and get this conflict.
 */
export function assertTransition(data: DocumentData | undefined, from: readonly string[], version: number | undefined, label = "document"): void {
  if (!data || !from.includes(data.status as string) || (version !== undefined && data.version !== version)) {
    throw new ConflictError(`This ${label} was changed by someone else or is no longer in a state that allows this action. Reload and try again.`);
  }
}

/** Fields every status change writes (version bump + updatedAt). */
export const bump = () => ({ version: FieldValue.increment(1), updatedAt: nowTs() });

// ─────────────────────────── Numbers & dates ───────────────────────────

export const q3 = (v: unknown) => dec.qty(v ?? 0);
export const m2 = (v: unknown) => dec.money(v ?? 0);
export const r4 = (v: unknown) => dec.rate(v ?? 0);
export const p2 = (v: unknown) => Number(dec.pct(v ?? 0)).toFixed(2);
export const optM2 = (v: unknown) => (v === null || v === undefined ? null : dec.money(v));
export const optR4 = (v: unknown) => (v === null || v === undefined ? null : dec.rate(v));
export const optQ3 = (v: unknown) => (v === null || v === undefined ? null : dec.qty(v));
export { enc, dec };
/** Stored qty ints → bigint milli-units. */
export const units = (v: unknown) => BigInt(typeof v === "number" ? v : 0);
export const qtyStr = (u: bigint) => fmtQty(u);
export const toMilliUnits = (s: string) => qtyUnits(s);
/** Date (UTC midnight business date) → "YYYY-MM-DD"; null-safe. */
export const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

// ─────────────────────────── Idempotency ───────────────────────────

/**
 * `idempotency/{kind}_{key}` → { id, number } of the record a client key created. Read in the
 * creating transaction (locks it) and created with the record, so a repeated submit — even two
 * racing — returns the first record instead of creating a second one.
 */
export const idemRef = (orgId: string, kind: string, key: string) => ref(orgId, COL.idempotency, `${kind}_${key.replace(/[^A-Za-z0-9_-]/g, "")}`);

export async function readIdempotent(orgId: string, kind: string, key: string): Promise<DocumentData | null> {
  const s = await idemRef(orgId, kind, key).get();
  return s.exists ? s.data()! : null;
}

// ─────────────────────────── Purchase order receipt status (shared) ───────────────────────────

export const OPEN_FOR_RECEIPT = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"] as const;
export const isOpenForReceipt = (status: string, allowUnapproved: boolean) => (OPEN_FOR_RECEIPT as readonly string[]).includes(status) || (allowUnapproved && status === "PENDING_APPROVAL");

/** procurement/po.refreshPoReceiptStatus as a pure function of the PO document (lines with qty ints). */
export function poReceiptStatus(po: DocumentData): string {
  if (!["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED"].includes(po.status)) return po.status;
  const lines = (po.lines ?? []) as DocumentData[];
  const any = lines.some((l) => (l.receivedQty ?? 0) > 0);
  const full = lines.every((l) => (l.acceptedQty ?? 0) >= (l.quantity ?? 0));
  return full ? "FULLY_RECEIVED" : any ? "PARTIALLY_RECEIVED" : po.sentAt ? (po.acknowledgedAt ? "ACKNOWLEDGED" : "SENT") : "APPROVED";
}

// ─────────────────────────── Project material read model ───────────────────────────

/**
 * `projectMaterial/{projectId}__{itemBrandId}` — what reached / left one project for one item–brand.
 * All values are qty ints (×1000). Written ONLY with `FieldValue.increment` in the transaction of the
 * business change (no read needed, no lost update):
 *   site.{TYPE}          net ledger quantity at the project's site store by EFFECTIVE movement type
 *                        (a reversal subtracts from the type it reverses) — stock engine
 *   offsiteClientDelivery CLIENT_DELIVERY for the project from a non-site location — stock engine
 *   challan.draft        draft site-challan quantity into the site (counts against the Sales Order)
 *   challan.sent         dispatched challan quantity into the site
 *   challan.received     received at site (incl. damaged)        challan.damaged  damaged on arrival
 *   challan.writtenOff   in-transit shortfall closed (returned to source or written off)
 *   traced.{soLineId}    dispatched quantity issued against a specific Sales-Order line
 *   grnDamagedRejected   damaged + rejected on posted supplier receipts of the project
 */
export type PmCounters = {
  site: Record<string, number>;
  offsiteClientDelivery: number;
  challan: { draft: number; sent: number; received: number; damaged: number; writtenOff: number };
  traced: Record<string, number>;
  grnDamagedRejected: number;
};

export const emptyPm = (): PmCounters => ({ site: {}, offsiteClientDelivery: 0, challan: { draft: 0, sent: 0, received: 0, damaged: 0, writtenOff: 0 }, traced: {}, grnDamagedRejected: 0 });

export function readPm(d: DocumentData | undefined): PmCounters {
  const e = emptyPm();
  if (!d) return e;
  return {
    site: { ...(d.site ?? {}) },
    offsiteClientDelivery: d.offsiteClientDelivery ?? 0,
    challan: { ...e.challan, ...(d.challan ?? {}) },
    traced: { ...(d.traced ?? {}) },
    grnDamagedRejected: d.grnDamagedRejected ?? 0,
  };
}

/** A delta to a projectMaterial doc (same shape, partial). */
export type PmDelta = { site?: Record<string, number>; offsiteClientDelivery?: number; challan?: Partial<PmCounters["challan"]>; traced?: Record<string, number>; grnDamagedRejected?: number };

export function addPm(base: PmCounters, d: PmDelta): PmCounters {
  const out = readPm(base);
  for (const [k, v] of Object.entries(d.site ?? {})) out.site[k] = (out.site[k] ?? 0) + v;
  out.offsiteClientDelivery += d.offsiteClientDelivery ?? 0;
  for (const [k, v] of Object.entries(d.challan ?? {})) out.challan[k as keyof PmCounters["challan"]] += v ?? 0;
  for (const [k, v] of Object.entries(d.traced ?? {})) out.traced[k] = (out.traced[k] ?? 0) + v;
  out.grnDamagedRejected += d.grnDamagedRejected ?? 0;
  return out;
}

export const pmRef = (orgId: string, projectId: string, itemBrandId: string) => ref(orgId, COL.projectMaterial, ids.projectMaterial(projectId, itemBrandId));

/** Write-only: applies a delta with atomic increments (merge). */
export function writePmDelta(tx: Transaction, orgId: string, projectId: string, itemBrandId: string, d: PmDelta): void {
  const inc = (n: number) => FieldValue.increment(n);
  const data: Record<string, unknown> = { organizationId: orgId, projectId, itemBrandId, updatedAt: nowTs() };
  const site: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d.site ?? {})) if (v) site[k] = inc(v);
  if (Object.keys(site).length) data.site = site;
  if (d.offsiteClientDelivery) data.offsiteClientDelivery = inc(d.offsiteClientDelivery);
  const ch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d.challan ?? {})) if (v) ch[k] = inc(v);
  if (Object.keys(ch).length) data.challan = ch;
  const tr: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d.traced ?? {})) if (v) tr[k] = inc(v);
  if (Object.keys(tr).length) data.traced = tr;
  if (d.grnDamagedRejected) data.grnDamagedRejected = inc(d.grnDamagedRejected);
  tx.set(pmRef(orgId, projectId, itemBrandId), data, { merge: true });
}

const s = (pm: PmCounters, t: string) => pm.site[t] ?? 0;

/** Net material that reached the project (billing / SO delivery basis). qty ints. */
export const pmDelivered = (pm: PmCounters) => pm.challan.sent - pm.challan.writtenOff - pm.challan.damaged + s(pm, "RECEIPT") + pm.offsiteClientDelivery - s(pm, "TRANSFER_OUT") - s(pm, "RETURN_TO_SUPPLIER");
/** Quantity already used against the Sales Order (drafts count; damage still counts as sent). */
export const pmAuthorityUsed = (pm: PmCounters) => pm.challan.draft + pm.challan.sent - pm.challan.writtenOff + s(pm, "RECEIPT") + pm.offsiteClientDelivery - s(pm, "TRANSFER_OUT") - s(pm, "RETURN_TO_SUPPLIER");
export const pmInTransit = (pm: PmCounters) => Math.max(0, pm.challan.sent - pm.challan.received - pm.challan.writtenOff);
export const pmConsumed = (pm: PmCounters) => s(pm, "CONSUMPTION") + s(pm, "CLIENT_DELIVERY");
export const pmReceivedAtSite = (pm: PmCounters) => s(pm, "RECEIPT") + s(pm, "TRANSFER_IN") + s(pm, "INWARD") + s(pm, "OPENING");
export const pmReturned = (pm: PmCounters) => s(pm, "TRANSFER_OUT") + s(pm, "RETURN_TO_SUPPLIER");

// ─────────────────────────── Sales-Order authority (Batch 5 rule) ───────────────────────────

export const CONFIRMED_SO = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED"] as const;
export const DRIVING_SO = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"] as const;

/**
 * Allowed brands of a Sales Order line (item–brand ids of ONE item): any of them may be bought, reserved and sent
 * to site for it. Older lines carry just `itemBrandId`.
 */
export const lineBrandIds = (l: DocumentData): string[] => (Array.isArray(l.allowedItemBrandIds) && l.allowedItemBrandIds.length ? (l.allowedItemBrandIds as string[]) : l.itemBrandId ? [l.itemBrandId as string] : []);
/** Brands a planning requirement covers (project requirements are per item; general stock per item–brand). */
export const reqBrandIds = (r: DocumentData | undefined): string[] => (r && Array.isArray(r.itemBrandIds) && r.itemBrandIds.length ? (r.itemBrandIds as string[]) : r?.itemBrandId ? [r.itemBrandId as string] : []);

/**
 * What the confirmed Sales Orders still allow for one ITEM of a project. Brands are interchangeable: `brands` is
 * every brand allowed on the project's lines of that item, `total` their quantity and `used` what was sent /
 * delivered in any of those brands. `group` (the item id) ties together the brands sharing one allowance.
 */
export type SoAuthority = { name: string; total: string; used: string; remaining: string; group: string; brands: string[] };

/**
 * READ phase. The confirmed Sales Orders of the project (read in the transaction → locked, so
 * concurrent issues / reservations for the project serialise) + the project-material docs.
 * Returns one entry per asked item–brand; brands of the same item share the same figures (same `group`).
 * A brand not allowed on any line of its item gets total 0.
 */
export async function soAuthorityFs(tx: Transaction, orgId: string, projectId: string, itemBrandIds: string[], names: Map<string, ItemBrandView>): Promise<Map<string, SoAuthority>> {
  const out = new Map<string, SoAuthority>();
  const uniqIbs = [...new Set(itemBrandIds)];
  if (!uniqIbs.length) return out;
  const sos = await tx.get(col(orgId, COL.salesOrders).where("projectId", "==", projectId).where("status", "in", [...CONFIRMED_SO]));
  const itemOf = (ib: string) => names.get(ib)?.itemId ?? `ib:${ib}`;
  // Per item: Σ quantity of its material lines and the union of their allowed brands.
  const byItem = new Map<string, { total: number; brands: Set<string> }>();
  for (const so of sos.docs) {
    for (const l of (so.get("lines") ?? []) as DocumentData[]) {
      if (l.kind !== "MATERIAL" || !l.itemBrandId) continue;
      const brands = lineBrandIds(l);
      const g = byItem.get(itemOf(brands[0]!)) ?? { total: 0, brands: new Set<string>() };
      g.total += l.quantity ?? 0;
      for (const b of brands) g.brands.add(b);
      byItem.set(itemOf(brands[0]!), g);
    }
  }
  const groups = [...new Set(uniqIbs.map(itemOf))];
  const pmIbs = [...new Set(groups.flatMap((gid) => [...(byItem.get(gid)?.brands ?? [])]))];
  const pms = pmIbs.length ? await tx.getAll(...pmIbs.map((ib) => pmRef(orgId, projectId, ib))) : [];
  const usedOf = new Map(pmIbs.map((ib, i) => [ib, Math.max(0, pmAuthorityUsed(readPm(pms[i]!.data())))]));
  for (const ib of uniqIbs) {
    const gid = itemOf(ib);
    const g = byItem.get(gid);
    const allowed = !!g && g.brands.has(ib);
    const brands = g ? [...g.brands] : [ib];
    const total = allowed ? g!.total : 0;
    const used = allowed ? brands.reduce((a, b) => a + (usedOf.get(b) ?? 0), 0) : 0;
    const label = names.get(ib)?.label ?? "This item";
    const name = allowed && brands.length > 1 ? `${names.get(ib)?.item.name ?? "This item"} (${brands.map((b) => names.get(b)?.brand.name ?? "").filter(Boolean).join(" / ")})` : label;
    out.set(ib, { name, total: dec.qty(total), used: dec.qty(used), remaining: dec.qty(Math.max(0, total - used)), group: allowed ? gid : `ib:${ib}`, brands: allowed ? brands : [ib] });
  }
  return out;
}

/**
 * Refuses site issues beyond the confirmed Sales Order (pure check on a prepared authority map). Brands of one item
 * share one allowance, so their quantities are added up before checking.
 */
export function assertWithinAuthority(auth: Map<string, SoAuthority>, wanted: Map<string, bigint>) {
  const byGroup = new Map<string, { a: SoAuthority; qty: bigint }>();
  for (const [ib, qty] of wanted) {
    const a = auth.get(ib)!;
    if (qtyUnits(a.total) <= BigInt(0)) throw new ValidationError(`${a.name} is not on a confirmed Sales Order of this project, so it cannot be issued to site. Add it to the Sales Order (amendment) first.`, { itemBrandId: "Not on the Sales Order." });
    const g = byGroup.get(a.group) ?? { a, qty: BigInt(0) };
    g.qty += qty;
    byGroup.set(a.group, g);
  }
  for (const { a, qty } of byGroup.values()) {
    if (qty > qtyUnits(a.remaining)) throw new ValidationError(`${a.name}: only ${a.remaining} is still authorised by the confirmed Sales Order (ordered ${a.total}, already sent / delivered ${a.used}); ${fmtQty(qty)} was entered.`, { quantity: `Max ${a.remaining}.` });
  }
}

// ─────────────────────────── Delivery → Sales Order lines & status ───────────────────────────

/**
 * READ phase of "refresh project delivery" (stores/challan.refreshProjectDelivery on Firestore):
 * reads the project's driving Sales Orders + their material docs, adds the deltas THIS transaction
 * writes (stock engine flows, challan counters), and returns the WRITE-phase function that sets each
 * SO line's `deliveredQty` and the order status. Delivered material per item–brand is given to the
 * SO lines it was traced to first (site challans issued against a line), the rest oldest order first.
 * Also advances the project status (PLANNING → ACTIVE → COMPLETED) like projects/lifecycle.
 */
export async function prepareDeliveryRefresh(tx: Transaction, orgId: string, actorId: string | null, projectIds: (string | null | undefined)[], deltas: Map<string, PmDelta> = new Map(), opts: { soOverrides?: Map<string, DocumentData> } = {}): Promise<() => void> {
  const writers: (() => void)[] = [];
  for (const projectId of new Set(projectIds.filter((p): p is string => !!p))) {
    const sosSnap = await tx.get(col(orgId, COL.salesOrders).where("projectId", "==", projectId).where("status", "in", [...DRIVING_SO]));
    const sos = sosSnap.docs.map((d) => opts.soOverrides?.get(d.id) ?? { ...d.data(), id: d.id }).sort((a, b) => (a.createdAt?.toMillis?.() ?? 0) - (b.createdAt?.toMillis?.() ?? 0) || String(a.number).localeCompare(String(b.number)));
    for (const [id, o] of opts.soOverrides ?? []) if (o.projectId === projectId && !sos.some((x) => x.id === id) && (DRIVING_SO as readonly string[]).includes(o.status)) sos.push(o as DocumentData & { id: string });
    // Every brand allowed on a material line: delivery of any of them counts for that line.
    const ibs = [...new Set(sos.flatMap((so) => ((so.lines ?? []) as DocumentData[]).filter((l) => l.kind === "MATERIAL" && l.itemBrandId).flatMap((l) => lineBrandIds(l))))];
    const pmSnaps = ibs.length ? await tx.getAll(...ibs.map((ib) => pmRef(orgId, projectId, ib))) : [];
    const pm = new Map(ibs.map((ib, i) => [ib, addPm(readPm(pmSnaps[i]!.data()), deltas.get(`${projectId}__${ib}`) ?? {})]));
    const projSnap = await tx.get(ref(orgId, COL.projects, projectId));
    const poApproved = projSnap.get("status") === "PLANNING" && !sos.length ? !(await tx.get(col(orgId, COL.purchaseOrders).where("projectId", "==", projectId).where("status", "in", ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"]).limit(1))).empty : false;

    // Allocate delivered quantity per item–brand to the lines that allow that brand: traced lines first, then
    // oldest order first. Lines allowing several brands collect delivery of each of them, up to their quantity.
    const deliveredByLine = new Map<string, number>();
    for (const ib of ibs) {
      const c = pm.get(ib)!;
      let left = Math.max(0, pmDelivered(c));
      const lines = sos.flatMap((so) => ((so.lines ?? []) as DocumentData[]).filter((l) => l.kind === "MATERIAL" && l.itemBrandId && lineBrandIds(l).includes(ib)).map((l) => ({ id: l.id as string, qty: (l.quantity ?? 0) as number })));
      for (const l of lines) {
        const t = Math.min(left, Math.max(0, c.traced[l.id] ?? 0), Math.max(0, l.qty - (deliveredByLine.get(l.id) ?? 0)));
        deliveredByLine.set(l.id, (deliveredByLine.get(l.id) ?? 0) + t);
        left -= t;
      }
      for (const l of lines) {
        const room = l.qty - (deliveredByLine.get(l.id) ?? 0);
        const t = Math.min(left, Math.max(0, room));
        deliveredByLine.set(l.id, (deliveredByLine.get(l.id) ?? 0) + t);
        left -= t;
      }
      // Anything beyond every line's quantity stays on the last (newest) line so nothing is lost.
      if (left > 0 && lines.length) deliveredByLine.set(lines[lines.length - 1]!.id, (deliveredByLine.get(lines[lines.length - 1]!.id) ?? 0) + left);
    }

    const finalStatus = new Map<string, string>();
    for (const so of sos) {
      const lines = ((so.lines ?? []) as DocumentData[]).map((l) => (l.kind === "MATERIAL" && l.itemBrandId ? { ...l, deliveredQty: deliveredByLine.get(l.id) ?? 0 } : l));
      const changed = lines.some((l, i) => (l.deliveredQty ?? 0) !== (((so.lines ?? []) as DocumentData[])[i]!.deliveredQty ?? 0));
      const material = lines.filter((l) => l.kind === "MATERIAL" && l.itemBrandId);
      let status = so.status as string;
      if (material.length && status !== "CLOSED") {
        const any = material.some((l) => (l.deliveredQty ?? 0) > 0);
        const all = material.every((l) => (l.deliveredQty ?? 0) >= (l.quantity ?? 0));
        status = all ? "FULFILLED" : any ? "PARTIALLY_FULFILLED" : "APPROVED";
      }
      finalStatus.set(so.id, status);
      if (changed || status !== so.status) {
        // An override is an SO this transaction already writes (e.g. being confirmed): the caller's
        // write must run BEFORE this writer, which then updates lines / status on top of it.
        writers.push(() => {
          const data: Record<string, unknown> = { lines, status, updatedAt: nowTs() };
          if (status !== so.status) data.version = FieldValue.increment(1);
          tx.update(ref(orgId, COL.salesOrders, so.id), data);
        });
      }
    }

    // Project lifecycle (projects/lifecycle.advanceProjectStatus).
    const p = projSnap.data();
    if (p && !p.archivedAt && ["PLANNING", "ACTIVE"].includes(p.status)) {
      const statuses = [...finalStatus.values()];
      let next = p.status as string;
      if (p.status === "PLANNING" && (statuses.length || poApproved)) next = "ACTIVE";
      if (statuses.length && statuses.every((x) => x === "FULFILLED" || x === "CLOSED") && statuses.some((x) => x === "FULFILLED")) next = "COMPLETED";
      if (next !== p.status) {
        writers.push(() => {
          tx.update(ref(orgId, COL.projects, projectId), { status: next, updatedAt: nowTs() });
          touch(tx, orgId, COL.projects);
          const why = next === "COMPLETED" ? "all approved sales orders are fully delivered" : "work started (approved sales order / purchase order)";
          auditTx(tx, { organizationId: orgId, actorId, action: "project.status_auto", entityType: "project", entityId: projectId, projectId, summary: `${p.code} status changed automatically: ${String(p.status).toLowerCase()} → ${next.toLowerCase()} (${why})` });
        });
      }
    }
  }
  return () => writers.forEach((w) => w());
}

/**
 * READ phase of projects/lifecycle.advanceProjectStatus for document approvals that do not touch
 * deliveries (PO finalize, SO confirm when the caller already wrote the SO): PLANNING → ACTIVE.
 */
export async function prepareProjectActivation(tx: Transaction, orgId: string, actorId: string | null, projectId: string | null | undefined): Promise<() => void> {
  if (!projectId) return () => undefined;
  const p = (await tx.get(ref(orgId, COL.projects, projectId))).data();
  if (!p || p.archivedAt || p.status !== "PLANNING") return () => undefined;
  return () => {
    tx.update(ref(orgId, COL.projects, projectId), { status: "ACTIVE", updatedAt: nowTs() });
    touch(tx, orgId, COL.projects);
    auditTx(tx, { organizationId: orgId, actorId, action: "project.status_auto", entityType: "project", entityId: projectId, projectId, summary: `${p.code} status changed automatically: planning → active (work started (approved sales order / purchase order))` });
  };
}

// ─────────────────────────── Request change (shared) ───────────────────────────

/** Notifies every active Super Admin (write-only, inside the caller's transaction). */
export async function superAdminIds(orgId: string, exceptId?: string): Promise<string[]> {
  const users = await loadAll(orgId, COL.users);
  return [...users.values()].filter((u) => u.roleKey === "SUPER_ADMIN" && u.status !== "INACTIVE" && u.id !== exceptId).map((u) => u.id);
}

export function notifyTx(tx: Transaction, orgId: string, userIds: string[], n: { type: string; title: string; body?: string | null; link?: string | null }) {
  const now = nowTs();
  for (const userId of userIds) tx.create(col(orgId, COL.notifications).doc(newId()), { organizationId: orgId, userId, type: n.type, title: n.title, body: n.body ?? null, link: n.link ?? null, readAt: null, createdAt: now });
}

export { claimUnique, enc as encNum };
