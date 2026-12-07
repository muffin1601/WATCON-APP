import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import Decimal from "decimal.js";
import { DOC_TYPES, fiscalYearOf, formatDocNumber, type DocType } from "@/lib/doc-numbering";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { usersById } from "@/lib/firebase/masters";
import { COL, ids } from "@/lib/firebase/paths";
import { auditTx, col, has, newId, nowTs, ref, toDate, toDateReq } from "@/lib/firebase/store";
import { cmpMoney, cmpQty, pctOf, subQty, taxModeFor } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { isSuperAdmin, parseInput, requireAnyPermission, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import {
  assertProjectUsableFs,
  assertTransition,
  dec,
  enc,
  ensureSiteLocationFs,
  getCommercialSettingsFs,
  isOpenForReceipt,
  itemBrandsById,
  locationsById,
  partiesById,
  prepareProjectActivation,
  projectRefs,
  scopeFilter,
  systemLocationsFs,
} from "@/modules/commercial/core.fs";
import { priceDocument } from "@/modules/commercial/pricing";
import type { EntityAccess } from "@/modules/documents/access";
import { Allocations, allocKey, prepareDocAllocations, type AllocLine } from "@/modules/planning/allocation.fs";
import type { Api } from "./po.types";
import { poFinancial, poListQuerySchema, poSchema } from "./po.shared";

/**
 * Purchase orders on Firestore (`purchaseOrders/{id}`, lines embedded; revisions in `poRevisions`).
 * Same rules as po.ts: one-step finalize for po.create users, amend / cancel / short-close of a
 * finalized PO = Super Admin, warehouse / office purchases are separate POs without a project, a
 * project PO buys only its Sales Order's actual shortage (allocation guard on the locked requirements).
 */

const D = Decimal;
const m2 = (v: unknown) => new D(dec.money(v ?? 0));
const q3 = (v: unknown) => dec.qty(v ?? 0);
const AMENDABLE = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"];
const day = (v: unknown) => (typeof v === "string" && v ? new Date(`${v}T00:00:00.000Z`) : null);

// ─────────────────────────── Numbering (several numbers in one transaction) ───────────────────────────

/** READ (last read of the transaction): n document numbers + the counter write. Same rules as allocateDocNumber. */
export async function docNumbers(tx: Transaction, orgId: string, docType: DocType, docDate: Date, n: number): Promise<{ numbers: string[]; write: () => void }> {
  const settings = await tx.get(ref(orgId, COL.settings, "org"));
  const series = (settings.get(`series.${docType}`) ?? null) as { prefix?: string; width?: number; includeFiscalYear?: boolean } | null;
  const prefix = series?.prefix ?? DOC_TYPES[docType].prefix;
  const width = series?.width ?? 4;
  const yearly = series?.includeFiscalYear ?? true;
  const fy = yearly ? fiscalYearOf(docDate) : "ALL";
  const r = ref(orgId, COL.counters, ids.counter(docType, fy));
  const start = ((await tx.get(r)).get("value") as number | undefined) ?? 0;
  const numbers = Array.from({ length: n }, (_, i) => formatDocNumber(prefix, yearly ? fy : null, start + i + 1, width));
  return { numbers, write: () => tx.set(r, { kind: "document", docType, fiscalYear: fy, value: start + n, updatedAt: nowTs() }, { merge: true }) };
}

// ─────────────────────────── Building ───────────────────────────

type PoData = ReturnType<typeof poSchema.parse>;

/** Validates and prices a PO from cached masters (outside the transaction). Lines keep their id. */
export async function buildPoFs(actor: Actor, data: PoData) {
  const orgId = actor.organizationId;
  const [parties, names, locs, settings, projects] = await Promise.all([partiesById(orgId), itemBrandsById(orgId), locationsById(orgId), getCommercialSettingsFs(orgId), projectRefs(orgId)]);
  const party = parties.get(data.partyId);
  if (!party || !party.isSupplier) throw new ValidationError("Choose a supplier.", { partyId: "Not a supplier." });
  if (party.status !== "ACTIVE") throw new ValidationError("This supplier is inactive.", { partyId: "Inactive supplier." });
  const mode = taxModeFor(settings.stateCode, party.stateCode);
  data.lines.forEach((l, i) => {
    const ib = names.get(l.itemBrandId);
    if (!ib) throw new ValidationError("Item–brand not found.", { [`lines.${i}.itemBrandId`]: "Not found." });
    if (ib.item.status !== "ACTIVE" || ib.brand.status !== "ACTIVE") throw new ValidationError(`${ib.item.name} is inactive.`, { [`lines.${i}.itemBrandId`]: "Inactive item or brand." });
  });
  const priced = priceDocument(data.lines, mode, { charges: data.charges, chargesGstRate: data.chargesGstRate, roundToRupee: data.roundToRupee });
  let locationId = data.deliveryLocationId;
  if (locationId) {
    const loc = locs.get(locationId);
    if (!loc || loc.status !== "ACTIVE" || !["WAREHOUSE", "SITE"].includes(loc.type)) throw new ValidationError("Choose an active delivery location.", { deliveryLocationId: "Invalid location." });
    if (loc.type === "SITE" && loc.projectId !== data.projectId) throw new ValidationError("Deliveries to a project site must be raised for that project.", { deliveryLocationId: "Site belongs to another project." });
  } else {
    locationId = data.projectId ? await ensureSiteLocationFs(orgId, data.projectId) : (await systemLocationsFs(orgId)).WAREHOUSE;
  }
  if (!data.projectId && data.purpose === "OFFICE" && data.lines.some((l) => l.requirementId)) throw new ValidationError("An office purchase cannot carry project or stock planning lines. Order those on a project or warehouse PO.", { purpose: "Office purchases are separate." });
  if (cmpMoney(data.advanceAmount, priced.totals.total) > 0) throw new ValidationError("Advance cannot exceed the order value.", { advanceAmount: "More than the PO total." });
  const header = {
    projectId: data.projectId,
    projectCode: data.projectId ? (projects(data.projectId)?.code ?? null) : null,
    purpose: (data.projectId ? "PROJECT" : (data.purpose ?? "WAREHOUSE")) as "PROJECT" | "WAREHOUSE" | "OFFICE",
    partyId: party.id,
    partyName: party.name,
    deliveryLocationId: locationId,
    deliveryAddress: data.deliveryAddress,
    orderDate: data.orderDate,
    expectedDate: data.expectedDate,
    paymentTerms: data.paymentTerms ?? (party.paymentTermsDays !== null ? `${party.paymentTermsDays} days from invoice` : null),
    advanceAmount: enc.money(cmpMoney(data.advanceAmount, "0") === 0 && data.advancePct ? pctOf(priced.totals.total, data.advancePct) : data.advanceAmount),
    advancePct: data.advancePct === null ? null : enc.pct(data.advancePct),
    creditDays: data.creditDays ?? party.paymentTermsDays ?? null,
    warranty: data.warranty,
    paymentMilestones: Array.isArray(data.paymentMilestones) ? JSON.parse(JSON.stringify(data.paymentMilestones)) : null,
    terms: data.terms ?? settings.poTerms,
    internalRemarks: data.internalRemarks,
    taxMode: mode,
    placeOfSupply: settings.stateCode,
    taxable: enc.money(priced.totals.taxable),
    discountTotal: enc.money(priced.totals.discount),
    cgst: enc.money(priced.totals.cgst),
    sgst: enc.money(priced.totals.sgst),
    igst: enc.money(priced.totals.igst),
    charges: enc.money(priced.totals.charges),
    chargesGstRate: enc.pct(data.chargesGstRate),
    roundOff: enc.money(priced.totals.roundOff),
    total: enc.money(priced.totals.total),
    rfqId: data.rfqId,
    prId: null as string | null,
  };
  const lines = priced.lines.map((l, i) => {
    const ib = names.get(l.itemBrandId)!;
    return {
      id: l.id ?? newId(),
      isNew: !l.id,
      lineNo: i + 1,
      itemBrandId: l.itemBrandId,
      itemId: ib.itemId,
      description: l.description,
      hsnCode: ib.item.hsnCode,
      unit: ib.item.unit,
      quantity: enc.qty(l.quantity),
      rate: enc.rate(l.rate),
      discountPct: enc.pct(l.discountPct),
      gstRate: enc.pct(l.gstRate),
      taxable: enc.money(l.amounts.taxable),
      taxAmount: enc.money(l.amounts.tax),
      total: enc.money(l.amounts.total),
      receivedQty: 0,
      acceptedQty: 0,
      rejectedQty: 0,
      returnedQty: 0,
      billedQty: 0,
      prLineId: null as string | null,
      quotationLineId: l.quotationLineId,
      rfqLineId: null as string | null,
      requirementId: l.requirementId,
      qtyText: l.quantity,
    };
  });
  return { header, lines, party };
}

export type BuiltPo = Awaited<ReturnType<typeof buildPoFs>>;

/** Final line fields (strips build-only helpers) and the derived query fields of the PO doc. */
function docLines(lines: BuiltPo["lines"]) {
  return lines.map(({ isNew: _n, qtyText: _q, ...l }) => l);
}
const derived = (lines: { itemBrandId: string; requirementId: string | null }[]) => ({ itemBrandIds: [...new Set(lines.map((l) => l.itemBrandId))], requirementIds: [...new Set(lines.map((l) => l.requirementId).filter((x): x is string => !!x))] });

/**
 * Per-transaction state shared by every PO a transaction creates (several POs from one award must see
 * each other's enquiry quantities): the allocation guard and the enquiry docs read so far.
 */
export class PoTxContext {
  readonly alloc: Allocations;
  readonly rfqs = new Map<string, { data: DocumentData; changed: boolean }>();
  constructor(
    readonly tx: Transaction,
    readonly orgId: string,
  ) {
    this.alloc = new Allocations(tx, orgId);
  }
  /** READ: enquiry docs (locked), cached for the transaction. */
  async loadRfqs(ids: string[]) {
    const want = [...new Set(ids.filter((x) => x && !this.rfqs.has(x)))];
    if (!want.length) return;
    const snaps = await this.tx.getAll(...want.map((r) => ref(this.orgId, COL.rfqs, r)));
    for (const s of snaps) if (s.exists) this.rfqs.set(s.id, { data: { ...s.data()!, lines: ((s.get("lines") ?? []) as DocumentData[]).map((l) => ({ ...l })) }, changed: false });
  }
  private extra: (() => void)[] = [];
  /** Registers a write to run with `commit()` (write phase). */
  onCommit(fn: () => void) {
    this.extra.push(fn);
  }
  /** WRITE: changed enquiry lines + requirement allocations (+ registered writes). */
  commit() {
    for (const fn of this.extra) fn();
    for (const [id, r] of this.rfqs) if (r.changed) this.tx.update(ref(this.orgId, COL.rfqs, id), { lines: r.data.lines, status: r.data.status, ...(r.data.awardNote !== undefined ? { awardNote: r.data.awardNote } : {}), version: (r.data.version ?? 1) + 1, updatedAt: nowTs() });
    this.alloc.commit();
  }
}

/**
 * READ phase of a new PO inside a caller's transaction (create, planning, quotation / award → PO):
 * links quotation lines to their enquiry lines (the PO TAKES OVER the enquiry's open quantity instead of
 * adding to it), runs the allocation guard on the locked requirements, and returns the doc writer.
 * Numbers are allocated by the caller afterwards (`docNumbers`, last read); then `ctx.commit()`.
 */
export async function preparePoCreate(ctx: PoTxContext, actor: Actor, built: BuiltPo, opts: { label?: string; status?: Record<string, unknown> } = {}) {
  const id = newId();
  const { tx, orgId } = ctx;
  const qlIds = [...new Set(built.lines.map((l) => l.quotationLineId).filter((x): x is string => !!x))];
  const takeOvers = new Map<number, AllocLine["takeOver"]>();
  if (qlIds.length) {
    const qlToRl = new Map<string, { rfqId: string; rfqLineId: string | null }>();
    for (let i = 0; i < qlIds.length; i += 30) {
      const qSnap = await tx.get(col(orgId, COL.supplierQuotations).where("lineIds", "array-contains-any", qlIds.slice(i, i + 30)));
      for (const q of qSnap.docs) for (const ql of (q.get("lines") ?? []) as DocumentData[]) qlToRl.set(ql.id, { rfqId: q.get("rfqId"), rfqLineId: ql.rfqLineId ?? null });
    }
    await ctx.loadRfqs([...qlToRl.values()].map((x) => x.rfqId));
    built.lines.forEach((l, i) => {
      const link = l.quotationLineId ? qlToRl.get(l.quotationLineId) : undefined;
      if (!link?.rfqLineId) return;
      const r = ctx.rfqs.get(link.rfqId);
      const rl = ((r?.data.lines ?? []) as DocumentData[]).find((x) => x.id === link.rfqLineId);
      if (!r || !rl) return;
      l.rfqLineId = rl.id;
      if (RFQ_LIVE.includes(r.data.status) && !rl.prLineId && rl.itemBrandId === l.itemBrandId) takeOvers.set(i, { rfqId: link.rfqId, rfqLineId: rl.id, requirementId: rl.requirementId ?? null, open: Math.max(0, (rl.quantity ?? 0) - (rl.orderedQty ?? 0)) });
      rl.orderedQty = (rl.orderedQty ?? 0) + l.quantity;
      r.changed = true;
    });
  }
  const allocLines: AllocLine[] = built.lines.map((l, i) => ({ lineId: l.id, requirementId: l.requirementId, itemBrandId: l.itemBrandId, quantity: l.qtyText, takeOver: takeOvers.get(i) ?? null }));
  await prepareDocAllocations(ctx.alloc, { kind: "po", id, projectId: built.header.projectId, label: opts.label ?? "This purchase order", capShortage: true }, allocLines);
  allocLines.forEach((a, i) => (built.lines[i]!.requirementId = a.requirementId));
  return { id, write: (number: string) => writePo(tx, actor, id, number, built, opts.status) };
}

export const RFQ_LIVE = ["DRAFT", "SENT", "RESPONSES_IN", "AWARD_PENDING", "AWARDED"];

function writePo(tx: Transaction, actor: Actor, id: string, number: string, built: BuiltPo, status: Record<string, unknown> | undefined) {
  const now = nowTs();
  const lines = docLines(built.lines);
  const doc = {
    organizationId: actor.organizationId,
    number,
    revision: 0,
    ...built.header,
    status: "DRAFT",
    statusNote: null,
    version: 1,
    createdById: actor.id,
    submittedById: null,
    submittedAt: null,
    approvedById: null,
    approvedAt: null,
    sentAt: null,
    acknowledgedAt: null,
    acknowledgementRef: null,
    closedAt: null,
    createdAt: now,
    updatedAt: now,
    lines,
    ...derived(lines),
    ...(status ?? {}),
  };
  tx.create(ref(actor.organizationId, COL.purchaseOrders, id), doc);
  auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "po.created", entityType: "purchase_order", entityId: id, projectId: built.header.projectId, summary: `Created PO ${number} for ${built.party.name}${built.header.projectCode ? ` (${built.header.projectCode})` : " (central store)"} – ₹${dec.money(built.header.total)}` });
  return doc;
}

// ─────────────────────────── Commands ───────────────────────────

export const createPo: Api["createPo"] = async (actor, input) => {
  requirePermission(actor, "po.create");
  const data = parseInput(poSchema, input);
  if (data.projectId) await assertProjectUsableFs(actor, data.projectId);
  const built = await buildPoFs(actor, data);
  const out = await adminDb().runTransaction(async (tx) => {
    const ctx = new PoTxContext(tx, actor.organizationId);
    const p = await preparePoCreate(ctx, actor, built);
    const nums = await docNumbers(tx, actor.organizationId, "PO", day(data.orderDate)!, 1);
    nums.write();
    ctx.commit();
    p.write(nums.numbers[0]!);
    return { id: p.id, number: nums.numbers[0]! };
  });
  return { ...out, projectId: data.projectId, status: "DRAFT" } as unknown as Awaited<ReturnType<Api["createPo"]>>;
};

async function loadScoped(actor: Actor, id: string) {
  const snap = await ref(actor.organizationId, COL.purchaseOrders, id).get();
  if (!snap.exists) throw new NotFoundError("Purchase order");
  const visible = await scopeFilter(actor);
  if (!visible(snap.get("projectId"))) throw new NotFoundError("Purchase order");
  return { ...snap.data()!, id: snap.id } as DocumentData & { id: string };
}

export const updatePo: Api["updatePo"] = async (actor, id, version, input) => {
  requirePermission(actor, "po.create");
  const data = parseInput(poSchema, input);
  const before = await loadScoped(actor, id);
  if (!["DRAFT", "REJECTED"].includes(before.status)) throw new ValidationError("Only draft or rejected purchase orders can be edited. Use Amend for approved orders.");
  if (data.projectId) await assertProjectUsableFs(actor, data.projectId);
  if (before.revision > 0 && (data.partyId !== before.partyId || data.projectId !== (before.projectId ?? null))) throw new ValidationError("Supplier and project cannot change in an amendment. Cancel / short-close and raise a new PO.");
  const built = await buildPoFs(actor, data);
  const orgId = actor.organizationId;
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(orgId, COL.purchaseOrders, id));
    assertTransition(snap.data(), ["DRAFT", "REJECTED"], version, "purchase order");
    const cur = snap.data()!;
    const existing = new Map(((cur.lines ?? []) as DocumentData[]).map((l) => [l.id, l]));
    for (const l of built.lines) {
      const old = !l.isNew ? existing.get(l.id) : undefined;
      if (!l.isNew && !old) throw new ValidationError("A line does not belong to this purchase order.");
      if (old) {
        if (!l.requirementId) l.requirementId = old.requirementId ?? null;
        const floor = Math.max(old.receivedQty ?? 0, old.billedQty ?? 0);
        if (l.quantity < floor) throw new ValidationError(`Line ${l.lineNo}: quantity cannot be below what was already received / billed (${dec.qty(floor)}).`, { [`lines.${l.lineNo - 1}.quantity`]: `Minimum ${dec.qty(floor)}.` });
        if (old.itemBrandId !== l.itemBrandId && ((old.receivedQty ?? 0) > 0 || (old.billedQty ?? 0) > 0)) throw new ValidationError(`Line ${l.lineNo}: the item of a received or billed line cannot change.`);
        Object.assign(l, { receivedQty: old.receivedQty ?? 0, acceptedQty: old.acceptedQty ?? 0, rejectedQty: old.rejectedQty ?? 0, returnedQty: old.returnedQty ?? 0, billedQty: old.billedQty ?? 0, rfqLineId: old.rfqLineId ?? null });
      }
    }
    const kept = new Set(built.lines.map((l) => l.id));
    for (const old of existing.values()) if (!kept.has(old.id) && ((old.receivedQty ?? 0) > 0 || (old.billedQty ?? 0) > 0)) throw new ValidationError(`Line ${old.lineNo} has receipts or bills and cannot be removed.`);
    // Enquiry lines: quantity ordered changes by the difference (moved allocation stays consistent).
    const rfqDelta = new Map<string, Map<string, number>>();
    const bumpRfq = (rfqId: string | null, rl: string | null, d: number) => {
      if (!rfqId || !rl || !d) return;
      const m = rfqDelta.get(rfqId) ?? new Map();
      m.set(rl, (m.get(rl) ?? 0) + d);
      rfqDelta.set(rfqId, m);
    };
    for (const old of existing.values()) bumpRfq(cur.rfqId ?? null, old.rfqLineId ?? null, -(old.quantity ?? 0));
    for (const l of built.lines) bumpRfq(cur.rfqId ?? null, l.rfqLineId, l.quantity);
    const rfqSnap = cur.rfqId ? await tx.get(ref(orgId, COL.rfqs, cur.rfqId)) : null;
    const alloc = new Allocations(tx, orgId);
    await alloc.load([...existing.values()].map((l) => l.requirementId));
    const rfq = rfqSnap?.data();
    const allocLines: AllocLine[] = built.lines.map((l) => {
      const rl = rfq && l.rfqLineId ? ((rfq.lines ?? []) as DocumentData[]).find((x) => x.id === l.rfqLineId) : undefined;
      const old = existing.get(l.id);
      const takeOver = rl && rfq && ["DRAFT", "SENT", "RESPONSES_IN", "AWARD_PENDING", "AWARDED"].includes(rfq.status) && rl.itemBrandId === l.itemBrandId ? { rfqId: cur.rfqId as string, rfqLineId: rl.id as string, requirementId: (rl.requirementId ?? null) as string | null, open: Math.max(0, (rl.quantity ?? 0) - ((rl.orderedQty ?? 0) - (old?.rfqLineId === rl.id ? (old?.quantity ?? 0) : 0))) } : null;
      return { lineId: l.id, requirementId: l.requirementId, itemBrandId: l.itemBrandId, quantity: l.qtyText, takeOver };
    });
    await prepareDocAllocations(alloc, { kind: "po", id, projectId: built.header.projectId, label: "This purchase order", capShortage: true }, allocLines);
    allocLines.forEach((a, i) => (built.lines[i]!.requirementId = a.requirementId));
    // Writes
    const lines = docLines(built.lines);
    tx.update(snap.ref, { ...built.header, rfqId: cur.rfqId ?? built.header.rfqId, lines, ...derived(lines), status: "DRAFT", statusNote: null, version: (cur.version ?? 1) + 1, updatedAt: nowTs() });
    if (rfqSnap?.exists) {
      const upd = rfqDelta.get(cur.rfqId) ?? new Map();
      tx.update(rfqSnap.ref, { lines: ((rfq!.lines ?? []) as DocumentData[]).map((x) => (upd.has(x.id) ? { ...x, orderedQty: Math.max(0, (x.orderedQty ?? 0) + upd.get(x.id)!) } : x)), updatedAt: nowTs() });
    }
    alloc.commit();
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "po.updated", entityType: "purchase_order", entityId: id, projectId: built.header.projectId, summary: `Edited PO ${cur.number}${cur.revision ? ` (amendment ${cur.revision})` : ""} – ₹${dec.money(built.header.total)}` });
  });
};

export const poAction: Api["poAction"] = async (actor, id, action, opts) => {
  const po = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const lines = (po.lines ?? []) as DocumentData[];
  const need = (cond: unknown, msg: string) => {
    if (!cond) throw new ValidationError(msg, { note: msg });
  };
  const log = (tx: Transaction, verb: string, extra = "") => auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `po.${action}`, entityType: "purchase_order", entityId: id, projectId: po.projectId ?? null, summary: `${verb} PO ${po.number}${extra}${opts.note ? ` – ${opts.note}` : ""}` });
  const receiptStatus = (ls: DocumentData[]) => {
    const anyReceived = ls.some((l) => (l.receivedQty ?? 0) > 0);
    const fully = ls.every((l) => (l.acceptedQty ?? 0) >= (l.quantity ?? 0));
    return anyReceived ? (fully ? "FULLY_RECEIVED" : "PARTIALLY_RECEIVED") : "APPROVED";
  };
  const run = <T,>(from: readonly string[], fn: (tx: Transaction, cur: DocumentData) => Promise<T> | T) =>
    adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref(orgId, COL.purchaseOrders, id));
      assertTransition(snap.data(), from, opts.version, "purchase order");
      return fn(tx, snap.data()!);
    });
  const now = nowTs();
  switch (action) {
    case "finalize":
    case "submit":
      requireAnyPermission(actor, ["po.create", "po.approve"]);
      return run(["DRAFT", "REJECTED"], async (tx, cur) => {
        const activate = await prepareProjectActivation(tx, orgId, actor.id, cur.projectId ?? null);
        tx.update(ref(orgId, COL.purchaseOrders, id), { status: receiptStatus(cur.lines ?? []), submittedById: actor.id, submittedAt: now, approvedById: actor.id, approvedAt: now, statusNote: null, version: (cur.version ?? 1) + 1, updatedAt: now });
        log(tx, "Finalized", ` (₹${dec.money(cur.total)})`);
        activate();
        return { approved: true };
      }) as unknown as ReturnType<Api["poAction"]>;
    case "approve":
    case "reject":
      requireAnyPermission(actor, ["po.create", "po.approve"]);
      if (action === "reject") need(opts.note, "Give a reason for rejecting.");
      return run(["PENDING_APPROVAL"], async (tx, cur) => {
        const activate = action === "approve" ? await prepareProjectActivation(tx, orgId, actor.id, cur.projectId ?? null) : () => undefined;
        tx.update(ref(orgId, COL.purchaseOrders, id), action === "approve" ? { status: receiptStatus(cur.lines ?? []), approvedById: actor.id, approvedAt: now, version: (cur.version ?? 1) + 1, updatedAt: now } : { status: "REJECTED", statusNote: opts.note, version: (cur.version ?? 1) + 1, updatedAt: now });
        log(tx, action === "approve" ? "Approved" : "Rejected", action === "approve" ? ` (₹${dec.money(cur.total)})` : "");
        activate();
      }) as unknown as ReturnType<Api["poAction"]>;
    case "send":
      requirePermission(actor, "po.create");
      return run(["APPROVED"], (tx, cur) => {
        tx.update(ref(orgId, COL.purchaseOrders, id), { status: "SENT", sentAt: now, version: (cur.version ?? 1) + 1, updatedAt: now });
        log(tx, "Marked sent", opts.via ? ` via ${opts.via}` : "");
      }) as unknown as ReturnType<Api["poAction"]>;
    case "acknowledge":
      requirePermission(actor, "po.create");
      return run(["SENT", "APPROVED"], (tx, cur) => {
        tx.update(ref(orgId, COL.purchaseOrders, id), { status: "ACKNOWLEDGED", acknowledgedAt: now, acknowledgementRef: opts.note ?? null, version: (cur.version ?? 1) + 1, updatedAt: now });
        log(tx, "Recorded supplier acknowledgement for");
      }) as unknown as ReturnType<Api["poAction"]>;
    case "amend":
      requireSuperAdmin(actor, "amend a finalized purchase order");
      need(opts.note, "Give the reason for the amendment.");
      return run(AMENDABLE, (tx, cur) => {
        const snapshot = { ...JSON.parse(JSON.stringify({ ...cur, createdAt: null, updatedAt: null, submittedAt: null, approvedAt: null, sentAt: null, acknowledgedAt: null })), total: dec.money(cur.total) };
        tx.create(col(orgId, COL.poRevisions).doc(newId()), { organizationId: orgId, poId: id, revision: cur.revision ?? 0, snapshot, reason: opts.note, createdById: actor.id, createdAt: now });
        tx.update(ref(orgId, COL.purchaseOrders, id), { status: "DRAFT", revision: (cur.revision ?? 0) + 1, approvedById: null, approvedAt: null, submittedById: null, submittedAt: null, statusNote: `Amendment ${(cur.revision ?? 0) + 1}: ${opts.note}`, version: (cur.version ?? 1) + 1, updatedAt: now });
        log(tx, "Opened amendment", ` ${(cur.revision ?? 0) + 1} of`);
      }) as unknown as ReturnType<Api["poAction"]>;
    case "cancel": {
      if (["DRAFT", "REJECTED", "PENDING_APPROVAL"].includes(po.status)) requireAnyPermission(actor, ["po.create", "po.cancel"]);
      else requireSuperAdmin(actor, "cancel a finalized purchase order");
      need(opts.note, "Give a reason for cancelling.");
      if (lines.some((l) => (l.receivedQty ?? 0) > 0)) throw new ValidationError("Material has already been received against this PO, so it cannot be cancelled. Use Short-close to stop further deliveries.");
      if (lines.some((l) => (l.billedQty ?? 0) > 0)) throw new ValidationError("Supplier bills exist against this PO. Cancel those bills first.");
      return adminDb().runTransaction(async (tx) => {
        const snap = await tx.get(ref(orgId, COL.purchaseOrders, id));
        assertTransition(snap.data(), ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "SENT", "ACKNOWLEDGED"], opts.version, "purchase order");
        const cur = snap.data()!;
        const pending = await tx.get(col(orgId, COL.grns).where("poId", "==", id).where("status", "in", ["DRAFT", "SUBMITTED"]).limit(1));
        if (!pending.empty) throw new ValidationError("There are site receipts in progress for this PO. Reject or cancel them first.");
        const curLines = (cur.lines ?? []) as DocumentData[];
        const rfqSnap = cur.rfqId ? await tx.get(ref(orgId, COL.rfqs, cur.rfqId)) : null;
        const alloc = new Allocations(tx, orgId);
        const rfq = rfqSnap?.data();
        const rfqLines = ((rfq?.lines ?? []) as DocumentData[]).map((x) => ({ ...x }));
        await alloc.load([...curLines.map((l) => l.requirementId), ...rfqLines.map((l) => l.requirementId)]);
        alloc.removeDoc("po", id);
        if (rfq) {
          for (const l of curLines) {
            const rl = rfqLines.find((x) => x.id === l.rfqLineId);
            if (rl) rl.orderedQty = Math.max(0, (rl.orderedQty ?? 0) - (l.quantity ?? 0));
          }
          if (["DRAFT", "SENT", "RESPONSES_IN", "AWARD_PENDING", "AWARDED"].includes(rfq.status)) for (const rl of rfqLines) if (rl.requirementId && !rl.prLineId) alloc.set(rl.requirementId, allocKey("rfq", cur.rfqId, rl.id), Math.max(0, (rl.quantity ?? 0) - (rl.orderedQty ?? 0)));
        }
        tx.update(snap.ref, { status: "CANCELLED", statusNote: opts.note, closedAt: now, version: (cur.version ?? 1) + 1, updatedAt: now });
        if (rfqSnap?.exists) tx.update(rfqSnap.ref, { lines: rfqLines, updatedAt: now });
        alloc.commit();
        log(tx, "Cancelled");
      }) as unknown as ReturnType<Api["poAction"]>;
    }
    case "close":
      requireSuperAdmin(actor, "short-close a purchase order");
      need(opts.note, "Give a reason for closing.");
      return adminDb().runTransaction(async (tx) => {
        const snap = await tx.get(ref(orgId, COL.purchaseOrders, id));
        assertTransition(snap.data(), ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED"], opts.version, "purchase order");
        const cur = snap.data()!;
        const curLines = (cur.lines ?? []) as DocumentData[];
        const alloc = new Allocations(tx, orgId);
        await alloc.load(curLines.map((l) => l.requirementId));
        // A short-closed PO keeps only what was accepted; the rest is free to order again.
        for (const l of curLines) if (l.requirementId) alloc.set(l.requirementId, allocKey("po", id, l.id), l.acceptedQty ?? 0);
        tx.update(snap.ref, { status: "CLOSED", statusNote: opts.note, closedAt: now, version: (cur.version ?? 1) + 1, updatedAt: now });
        alloc.commit();
        log(tx, "Short-closed");
      }) as unknown as ReturnType<Api["poAction"]>;
  }
};

/** Current version of a PO (used by "Save & finalize" in the actions). */
export async function poVersion(actor: Actor, id: string): Promise<number> {
  return (await loadScoped(actor, id)).version ?? 1;
}

// ─────────────────────────── Queries ───────────────────────────

/** PO document → the PostgreSQL row shape (Decimal / Date) used by the pages and pdf builders. */
export async function poRow(actor: Actor, d: DocumentData & { id: string }) {
  const orgId = actor.organizationId;
  const [parties, names, locs, users, proj] = await Promise.all([partiesById(orgId), itemBrandsById(orgId), locationsById(orgId), usersById(orgId), projectRefs(orgId)]);
  const reqIds = [...new Set(((d.lines ?? []) as DocumentData[]).map((l) => l.requirementId).filter(Boolean))] as string[];
  const reqSnaps = reqIds.length ? await adminDb().getAll(...reqIds.map((r) => ref(orgId, COL.requirements, r))) : [];
  const reqProject = new Map(reqSnaps.filter((s) => s.exists).map((s) => [s.id, s.get("projectId") ?? null]));
  const party = parties.get(d.partyId);
  const loc = locs.get(d.deliveryLocationId);
  const user = (uid: string | null | undefined) => (uid && users.get(uid) ? { id: uid, fullName: users.get(uid)!.fullName } : null);
  const p = proj(d.projectId);
  return {
    id: d.id,
    organizationId: d.organizationId,
    number: d.number,
    revision: d.revision ?? 0,
    projectId: d.projectId ?? null,
    purpose: d.purpose,
    partyId: d.partyId,
    deliveryLocationId: d.deliveryLocationId,
    deliveryAddress: d.deliveryAddress ?? null,
    orderDate: day(d.orderDate)!,
    expectedDate: day(d.expectedDate),
    paymentTerms: d.paymentTerms ?? null,
    advanceAmount: m2(d.advanceAmount),
    advancePct: d.advancePct === null || d.advancePct === undefined ? null : new D(dec.pct(d.advancePct)),
    creditDays: d.creditDays ?? null,
    warranty: d.warranty ?? null,
    paymentMilestones: d.paymentMilestones ?? null,
    terms: d.terms ?? null,
    internalRemarks: d.internalRemarks ?? null,
    taxMode: d.taxMode,
    placeOfSupply: d.placeOfSupply ?? null,
    taxable: m2(d.taxable),
    discountTotal: m2(d.discountTotal),
    cgst: m2(d.cgst),
    sgst: m2(d.sgst),
    igst: m2(d.igst),
    charges: m2(d.charges),
    chargesGstRate: new D(dec.pct(d.chargesGstRate ?? 0)),
    roundOff: m2(d.roundOff),
    total: m2(d.total),
    status: d.status,
    statusNote: d.statusNote ?? null,
    rfqId: d.rfqId ?? null,
    prId: null,
    version: d.version ?? 1,
    createdById: d.createdById,
    submittedById: d.submittedById ?? null,
    submittedAt: toDate(d.submittedAt),
    approvedById: d.approvedById ?? null,
    approvedAt: toDate(d.approvedAt),
    sentAt: toDate(d.sentAt),
    acknowledgedAt: toDate(d.acknowledgedAt),
    acknowledgementRef: d.acknowledgementRef ?? null,
    closedAt: toDate(d.closedAt),
    createdAt: toDateReq(d.createdAt),
    updatedAt: toDateReq(d.updatedAt),
    project: p ? { id: p.id, code: p.code, name: p.name } : null,
    party: party ? { id: party.id, code: party.code, name: party.name, gstin: party.gstin, stateCode: party.stateCode, address: party.address, city: party.city, phone: party.phone, email: party.email, whatsappNumber: party.whatsappNumber } : { id: d.partyId, code: "", name: d.partyName ?? "Supplier", gstin: null, stateCode: null, address: null, city: null, phone: null, email: null, whatsappNumber: null },
    deliveryLocation: { id: d.deliveryLocationId, name: loc?.name ?? "—", address: loc?.address ?? null, type: loc?.type ?? "WAREHOUSE" },
    createdBy: user(d.createdById) ?? { id: d.createdById, fullName: "—" },
    submittedBy: user(d.submittedById),
    approvedBy: user(d.approvedById),
    pr: null,
    lines: ((d.lines ?? []) as DocumentData[]).map((l) => {
      const ib = names.get(l.itemBrandId);
      const rp = l.requirementId && reqProject.has(l.requirementId) ? reqProject.get(l.requirementId) : undefined;
      const rpRef = rp ? proj(rp) : null;
      return {
        id: l.id,
        poId: d.id,
        lineNo: l.lineNo,
        itemBrandId: l.itemBrandId,
        itemId: l.itemId,
        description: l.description ?? null,
        hsnCode: l.hsnCode ?? null,
        unit: l.unit,
        quantity: new D(q3(l.quantity)),
        rate: new D(dec.rate(l.rate)),
        discountPct: new D(dec.pct(l.discountPct ?? 0)),
        gstRate: new D(dec.pct(l.gstRate ?? 0)),
        taxable: m2(l.taxable),
        taxAmount: m2(l.taxAmount),
        total: m2(l.total),
        receivedQty: new D(q3(l.receivedQty)),
        acceptedQty: new D(q3(l.acceptedQty)),
        rejectedQty: new D(q3(l.rejectedQty)),
        returnedQty: new D(q3(l.returnedQty)),
        billedQty: new D(q3(l.billedQty)),
        prLineId: null,
        quotationLineId: l.quotationLineId ?? null,
        requirementId: l.requirementId ?? null,
        itemBrand: { id: l.itemBrandId, item: { id: ib?.item.id ?? l.itemId, code: ib?.item.code ?? "", name: ib?.item.name ?? "Item", unit: ib?.item.unit ?? l.unit, hsnCode: ib?.item.hsnCode ?? null }, brand: { id: ib?.brand.id ?? "", name: ib?.brand.name ?? "" } },
        requirement: l.requirementId && reqProject.has(l.requirementId) ? { id: l.requirementId, project: rpRef ? { id: rpRef.id, code: rpRef.code } : null } : null,
      };
    }),
  };
}

export const getPo: Api["getPo"] = async (actor, id) => {
  requirePermission(actor, "po.view");
  const d = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const [row, settings, revSnap, grnSnap, rfqSnap, users, billSnap, paySnap] = await Promise.all([
    poRow(actor, d),
    getCommercialSettingsFs(orgId),
    col(orgId, COL.poRevisions).where("poId", "==", id).get(),
    col(orgId, COL.grns).where("poId", "==", id).get(),
    d.rfqId ? ref(orgId, COL.rfqs, d.rfqId).get() : Promise.resolve(null),
    usersById(orgId),
    col(orgId, COL.supplierBills).where("poId", "==", id).get(),
    col(orgId, COL.payments).where("poId", "==", id).where("status", "==", "POSTED").get(),
  ]);
  const po = {
    ...row,
    rfq: rfqSnap?.exists ? { id: rfqSnap.id, number: rfqSnap.get("number") as string } : null,
    revisions: revSnap.docs.map((r) => ({ id: r.id, poId: id, revision: r.get("revision"), snapshot: r.get("snapshot"), reason: r.get("reason"), createdById: r.get("createdById"), createdAt: toDateReq(r.get("createdAt")), createdBy: { fullName: users.get(r.get("createdById"))?.fullName ?? "—" } })).sort((a, b) => b.revision - a.revision),
    grns: grnSnap.docs.map((g) => ({ id: g.id, number: g.get("number") as string, status: g.get("status") as string, receiptDate: day(g.get("receiptDate")) ?? toDateReq(g.get("createdAt")), _c: toDateReq(g.get("createdAt")).getTime() })).sort((a, b) => b._c - a._c).map(({ _c: _x, ...g }) => g),
    // Supplier bills (all statuses, newest first) and posted supplier payments made against this PO (Batch 4).
    bills: billSnap.docs.map((b) => ({ id: b.id, number: b.get("number") as string, supplierInvoiceNo: b.get("supplierInvoiceNo") as string, status: b.get("status") as string, total: m2(b.get("total")), paidAmount: m2(b.get("paidAmount")), netPayable: m2(b.get("netPayable")), adjustedAmount: m2(b.get("adjustedAmount")), _c: toDateReq(b.get("createdAt")).getTime() })).sort((a, b) => b._c - a._c),
    payments: paySnap.docs.map((p) => ({ id: p.id, number: p.get("number") as string, amount: m2(p.get("amount")), allocatedAmount: m2(p.get("allocatedAmount")), paymentDate: day(p.get("paymentDate")) ?? toDateReq(p.get("createdAt")) })).sort((a, b) => a.paymentDate.getTime() - b.paymentDate.getTime()),
  };
  const dec2 = (x: Decimal) => x.toFixed(2);
  const dec3 = (x: Decimal) => x.toFixed(3).replace(/\.?0+$/, "") || "0";
  const dec4 = (x: Decimal) => x.toFixed(4).replace(/\.?0+$/, "") || "0";
  const anyReceived = po.lines.some((l) => cmpQty(dec3(l.receivedQty), "0") > 0);
  const financial = poFinancial(po as unknown as Parameters<typeof poFinancial>[0]);
  return {
    financial,
    po: {
      ...po,
      total: dec2(po.total),
      taxable: dec2(po.taxable),
      cgst: dec2(po.cgst),
      sgst: dec2(po.sgst),
      igst: dec2(po.igst),
      charges: dec2(po.charges),
      roundOff: dec2(po.roundOff),
      discountTotal: dec2(po.discountTotal),
      advanceAmount: dec2(po.advanceAmount),
      lines: po.lines.map((l) => ({ ...l, quantity: dec3(l.quantity), rate: dec4(l.rate), discountPct: dec2(l.discountPct), gstRate: dec2(l.gstRate), taxable: dec2(l.taxable), taxAmount: dec2(l.taxAmount), total: dec2(l.total), receivedQty: dec3(l.receivedQty), acceptedQty: dec3(l.acceptedQty), rejectedQty: dec3(l.rejectedQty), returnedQty: dec3(l.returnedQty), billedQty: dec3(l.billedQty), pendingQty: cmpQty(dec3(l.quantity), dec3(l.acceptedQty)) > 0 ? subQty(dec3(l.quantity), dec3(l.acceptedQty)) : "0" })),
      bills: po.bills.map(({ _c, ...b }) => ({ ...b, total: dec2(b.total), paidAmount: dec2(b.paidAmount) })),
      payments: po.payments.map((p) => ({ ...p, amount: dec2(p.amount), unallocated: dec2(p.amount.minus(p.allocatedAmount)) })),
    },
    paidToDate: po.bills.filter((b) => b.status !== "CANCELLED").reduce((a, b) => a.plus(b.paidAmount), new D(0)).toFixed(2),
    /** Paid against this PO but not yet set against its bills (supplier advance). */
    advanceOnPo: po.payments.reduce((a, p) => a.plus(p.amount.minus(p.allocatedAmount)), new D(0)).toFixed(2),
    can: {
      edit: can(actor, "po.create") && ["DRAFT", "REJECTED"].includes(po.status),
      submit: can(actor, "po.create") && ["DRAFT", "REJECTED"].includes(po.status),
      finalize: can(actor, "po.create") && ["DRAFT", "REJECTED"].includes(po.status),
      finalizeApproves: can(actor, "po.create") && ["DRAFT", "REJECTED"].includes(po.status),
      approve: po.status === "PENDING_APPROVAL" && (can(actor, "po.create") || can(actor, "po.approve")),
      approveBlockedReason: null as string | null,
      send: can(actor, "po.create") && po.status === "APPROVED",
      acknowledge: can(actor, "po.create") && ["SENT", "APPROVED"].includes(po.status),
      amend: isSuperAdmin(actor) && AMENDABLE.includes(po.status),
      cancel: !anyReceived && (["DRAFT", "PENDING_APPROVAL", "REJECTED"].includes(po.status) ? can(actor, "po.create") || can(actor, "po.cancel") : isSuperAdmin(actor) && ["APPROVED", "SENT", "ACKNOWLEDGED"].includes(po.status)),
      close: isSuperAdmin(actor) && ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED"].includes(po.status),
      requestChange: !isSuperAdmin(actor) && can(actor, "po.create") && !["DRAFT", "REJECTED", "CANCELLED", "CLOSED"].includes(po.status),
      receive: can(actor, "grn.create") && isOpenForReceipt(po.status, settings.allowReceiptOnUnapprovedPo),
      bill: can(actor, "bills.manage") && ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"].includes(po.status),
      pay: can(actor, "payments.manage") && !["DRAFT", "PENDING_APPROVAL", "REJECTED", "CANCELLED"].includes(po.status),
    },
  } as unknown as Awaited<ReturnType<Api["getPo"]>>;
};

export const listPos: Api["listPos"] = async (actor, raw) => {
  requirePermission(actor, "po.view");
  const q = poListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const [snap, visible, parties, names, proj] = await Promise.all([q.projectId ? col(orgId, COL.purchaseOrders).where("projectId", "==", q.projectId).get() : col(orgId, COL.purchaseOrders).get(), scopeFilter(actor), partiesById(orgId), itemBrandsById(orgId), projectRefs(orgId)]);
  const base = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as DocumentData & { id: string }).filter((d) => visible(d.projectId));
  const open = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"];
  const rows = base.filter((d) => (!q.status || d.status === q.status) && (!q.pending || open.includes(d.status)) && (!q.partyId || d.partyId === q.partyId) && (!q.from || d.orderDate >= q.from) && (!q.to || d.orderDate <= q.to) && (!q.q || has(d.number, q.q) || has(parties.get(d.partyId)?.name ?? d.partyName, q.q) || ((d.lines ?? []) as DocumentData[]).some((l) => has(names.get(l.itemBrandId)?.item.name, q.q!))));
  rows.sort((a, b) => String(b.orderDate).localeCompare(String(a.orderDate)) || toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime());
  const byStatus: Record<string, { count: number; total: string }> = {};
  for (const d of base) {
    const cur = byStatus[d.status] ?? { count: 0, total: "0.00" };
    byStatus[d.status] = { count: cur.count + 1, total: dec.money(enc.money(cur.total) + (d.total ?? 0)) };
  }
  return {
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    query: q,
    rows: rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize).map((d) => {
      const p = proj(d.projectId);
      const party = parties.get(d.partyId);
      return { id: d.id, number: d.number, revision: d.revision ?? 0, status: d.status, projectId: d.projectId ?? null, partyId: d.partyId, purpose: d.purpose, orderDate: day(d.orderDate)!, expectedDate: day(d.expectedDate), total: dec.money(d.total), project: p ? { id: p.id, code: p.code } : null, party: { id: d.partyId, name: party?.name ?? d.partyName ?? "" } };
    }),
    byStatus,
    filteredValue: dec.money(rows.reduce((a, d) => a + (d.total ?? 0), 0)),
  } as unknown as Awaited<ReturnType<Api["listPos"]>>;
};

export const poAccess: Api["poAccess"] = async (actor, id): Promise<EntityAccess | null> => {
  if (!can(actor, "po.view")) return null;
  const snap = await ref(actor.organizationId, COL.purchaseOrders, id).get();
  if (!snap.exists || !(await scopeFilter(actor))(snap.get("projectId"))) return null;
  return { projectId: snap.get("projectId") ?? null, label: snap.get("number"), canView: true, canUpload: can(actor, "po.create") || can(actor, "po.approve"), locked: !["DRAFT", "REJECTED"].includes(snap.get("status")) };
};

/** Requisitions are retired; none exist on Firestore. */
export const prefillFromPr: Api["prefillFromPr"] = async () => {
  throw new NotFoundError("Requisition");
};

