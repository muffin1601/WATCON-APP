import "server-only";
import { randomBytes } from "node:crypto";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import Decimal from "decimal.js";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { usersById } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { auditTx, col, has, newId, nowTs, ref, toDate, toDateReq } from "@/lib/firebase/store";
import { addQty, cmpQty, divRound, fmtMoney, lineAmounts, money, qtyUnits, SCALE, subQty, taxModeFor, toUnits, unitRate } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { parseInput, requireAnyPermission, requirePermission } from "@/modules/commercial/core";
import { assertProjectUsableFs, assertTransition, dec, enc, getCommercialSettingsFs, itemBrandsById, locationsById, partiesById, prepareProjectActivation, projectRefs, scopeFilter } from "@/modules/commercial/core.fs";
import type { EntityAccess } from "@/modules/documents/access";
import { allocKey, prepareDocAllocations, type AllocLine } from "@/modules/planning/allocation.fs";
import { startOfToday } from "@/modules/tasks/rules";
import { buildPoFs, docNumbers, preparePoCreate, PoTxContext, RFQ_LIVE } from "./po.fs";
import { poSchema } from "./po.shared";
import { supplierPerformance } from "./performance";
import type { Api } from "./rfq.types";
import { addSuppliersSchema, awardSchema, convertQuotationSchema, quotationSchema, rfqListQuerySchema, rfqSchema, supplierTermsSummary } from "./rfq.shared";
import type { ComparisonQuote } from "./rfq.types";

/**
 * Rate enquiries (optional) on Firestore: `rfqs/{id}` (lines + invited suppliers embedded; each line
 * keeps `orderedQty` = quantity on live POs from it) and `supplierQuotations/{id}` (lines embedded,
 * `lineIds[]` for lookups). An open enquiry keeps its unordered remainder allocated to the planning
 * requirement; a PO from its quotation moves that quantity (never double counted).
 */

const D = Decimal;
const day = (v: unknown) => (typeof v === "string" && v ? new Date(`${v}T00:00:00.000Z`) : null);
const dec2 = (x: Decimal) => x.toFixed(2);
const dec3 = (x: Decimal) => x.toFixed(3).replace(/\.?0+$/, "") || "0";
const dec4 = (x: Decimal) => x.toFixed(4).replace(/\.?0+$/, "") || "0";
type Doc = DocumentData & { id: string };

async function loadRfq(actor: Actor, id: string): Promise<Doc> {
  const snap = await ref(actor.organizationId, COL.rfqs, id).get();
  if (!snap.exists || !(await scopeFilter(actor))(snap.get("projectId"))) throw new NotFoundError("Rate enquiry");
  return { ...snap.data()!, id: snap.id };
}

const supplierToken = () => randomBytes(32).toString("hex");

export type RfqLineDoc = { id: string; itemId: string; itemBrandId: string | null; quantity: number; requirementId: string | null };

export const createRfq: Api["createRfq"] = async (actor, input) => createRfqWith(actor, input);

/** createRfq with an optional READ-phase hook (planning: general-stock requirements in the same transaction). */
export async function createRfqWith(actor: Actor, input: unknown, hook?: (ctx: PoTxContext, lines: RfqLineDoc[]) => Promise<void>) {
  requirePermission(actor, "rfq.manage");
  const data = parseInput(rfqSchema, input);
  const orgId = actor.organizationId;
  if (data.projectId) await assertProjectUsableFs(actor, data.projectId);
  if (data.prId) throw new ValidationError("Requisitions are retired; raise the enquiry from material planning.", { prId: "Invalid requisition." });
  const [locs, names, parties] = await Promise.all([locationsById(orgId), itemBrandsById(orgId), partiesById(orgId)]);
  if (data.deliveryLocationId) {
    const l = locs.get(data.deliveryLocationId);
    if (!l || l.status !== "ACTIVE" || !["WAREHOUSE", "SITE"].includes(l.type) || (l.type === "SITE" && l.projectId !== data.projectId)) throw new ValidationError("Choose an active delivery location for this project.", { deliveryLocationId: "Invalid location." });
  }
  const items = new Map([...names.values()].map((v) => [v.itemId, v.item]));
  data.lines.forEach((line, i) => {
    if (line.itemBrandId && names.get(line.itemBrandId)?.itemId !== line.itemId) throw new ValidationError("The brand must belong to the selected item.", { [`lines.${i}.itemBrandId`]: "Invalid item brand." });
    if (!items.has(line.itemId)) throw new ValidationError("Item not found.", { [`lines.${i}.itemId`]: "Not found." });
  });
  const supplierIds = [...new Set(data.supplierIds)];
  if (supplierIds.some((s) => !parties.get(s)?.isSupplier || parties.get(s)?.status !== "ACTIVE")) throw new ValidationError("Every invited party must be an active supplier.", { supplierIds: "Invalid supplier." });
  const id = newId();
  const lines = data.lines.map((l, i) => ({ id: newId(), lineNo: i + 1, itemId: l.itemId, itemBrandId: l.itemBrandId, acceptableBrands: l.acceptableBrands, quantity: enc.qty(l.quantity), unit: items.get(l.itemId)!.unit, specifications: l.specifications, prLineId: null, requirementId: l.requirementId, orderedQty: 0 }));
  const now = nowTs();
  const suppliers = supplierIds.map((partyId) => ({ id: newId(), partyId, status: "INVITED", sentAt: null, sentVia: null, accessToken: supplierToken(), viewedAt: null, createdAt: now }));
  const number = await adminDb().runTransaction(async (tx) => {
    const ctx = new PoTxContext(tx, orgId);
    if (hook) await hook(ctx, lines);
    // Lines without a brand cannot be tied to a requirement (planning is per item–brand).
    const allocLines: AllocLine[] = lines.filter((l) => l.itemBrandId).map((l) => ({ lineId: l.id, requirementId: l.requirementId, itemBrandId: l.itemBrandId!, quantity: dec.qty(l.quantity) }));
    if (data.projectId && lines.some((l) => !l.itemBrandId)) throw new ValidationError("Pick the brand for every line of a project enquiry (it is tied to the Sales Order).", { lines: "Brand required." });
    await prepareDocAllocations(ctx.alloc, { kind: "rfq", id, projectId: data.projectId, label: "This rate enquiry", capShortage: true }, allocLines);
    for (const a of allocLines) lines.find((l) => l.id === a.lineId)!.requirementId = a.requirementId;
    const nums = await docNumbers(tx, orgId, "RFQ", startOfToday(), 1);
    nums.write();
    ctx.commit();
    tx.create(ref(orgId, COL.rfqs, id), {
      organizationId: orgId,
      number: nums.numbers[0],
      projectId: data.projectId,
      prId: null,
      title: data.title,
      deliveryLocationId: data.deliveryLocationId,
      deliveryAddress: data.deliveryAddress,
      requiredBy: data.requiredBy,
      responseDue: data.responseDue,
      paymentTerms: data.paymentTerms,
      freightTerms: data.freightTerms,
      taxTerms: data.taxTerms,
      validityDays: data.validityDays,
      specifications: data.specifications,
      status: "DRAFT",
      awardNote: null,
      awardProposedById: null,
      awardProposedAt: null,
      awardApprovedById: null,
      awardApprovedAt: null,
      version: 1,
      createdById: actor.id,
      createdAt: now,
      updatedAt: now,
      lines,
      suppliers,
      supplierTokens: suppliers.map((s) => s.accessToken),
      itemBrandIds: [...new Set(lines.map((l) => l.itemBrandId).filter(Boolean))],
    });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "rfq.created", entityType: "rfq", entityId: id, projectId: data.projectId, summary: `Created rate enquiry ${nums.numbers[0]} – ${data.title} (${data.lines.length} items, ${supplierIds.length} suppliers)` });
    return nums.numbers[0]!;
  });
  return { id, number, projectId: data.projectId, status: "DRAFT" } as unknown as Awaited<ReturnType<Api["createRfq"]>>;
}

export const addRfqSuppliers: Api["addRfqSuppliers"] = async (actor, id, input) => {
  requirePermission(actor, "rfq.manage");
  const data = parseInput(addSuppliersSchema, input);
  const rfq = await loadRfq(actor, id);
  if (!["DRAFT", "SENT", "RESPONSES_IN"].includes(rfq.status)) throw new ValidationError("Suppliers can only be added while the enquiry is open (before the award is made).");
  const already = new Set(((rfq.suppliers ?? []) as DocumentData[]).map((s) => s.partyId));
  const idsNew = [...new Set(data.supplierIds)].filter((p) => !already.has(p));
  if (!idsNew.length) throw new ValidationError("These suppliers are already on the enquiry.", { supplierIds: "Already invited." });
  const parties = await partiesById(actor.organizationId);
  if (idsNew.some((p) => !parties.get(p)?.isSupplier || parties.get(p)?.status !== "ACTIVE")) throw new ValidationError("Every invited party must be an active supplier.", { supplierIds: "Invalid supplier." });
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(actor.organizationId, COL.rfqs, id));
    const cur = snap.data()!;
    const now = nowTs();
    const have = new Set(((cur.suppliers ?? []) as DocumentData[]).map((s) => s.partyId));
    const add = idsNew.filter((p) => !have.has(p)).map((partyId) => ({ id: newId(), partyId, status: "INVITED", sentAt: null, sentVia: null, accessToken: supplierToken(), viewedAt: null, createdAt: now }));
    const suppliers = [...(cur.suppliers ?? []), ...add];
    tx.update(snap.ref, { suppliers, supplierTokens: suppliers.map((s: DocumentData) => s.accessToken), version: (cur.version ?? 1) + 1, updatedAt: now });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "rfq.suppliers_added", entityType: "rfq", entityId: id, projectId: cur.projectId ?? null, summary: `Added ${add.length} supplier(s) to ${cur.number}: ${add.map((a) => parties.get(a.partyId)!.name).join(", ")}` });
  });
  return { added: idsNew.length };
};

export const prefillRfqFromPr: Api["prefillRfqFromPr"] = async () => {
  throw new NotFoundError("Requisition");
};

/** Requirement entries of an enquiry: open remainder while open, none once cancelled / closed. */
function rfqEntries(ctx: PoTxContext, rfqId: string, rfq: DocumentData, open: boolean) {
  for (const l of (rfq.lines ?? []) as DocumentData[]) if (l.requirementId && !l.prLineId) ctx.alloc.set(l.requirementId, allocKey("rfq", rfqId, l.id), open ? Math.max(0, (l.quantity ?? 0) - (l.orderedQty ?? 0)) : 0);
}

export const rfqAction: Api["rfqAction"] = async (actor, id, action, opts) => {
  const rfq = await loadRfq(actor, id);
  const orgId = actor.organizationId;
  const log = (tx: Transaction, verb: string) => auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `rfq.${action}`, entityType: "rfq", entityId: id, projectId: rfq.projectId ?? null, summary: `${verb} ${rfq.number}${opts.note ? ` – ${opts.note}` : ""}` });
  const run = (from: string[], fn: (tx: Transaction, cur: DocumentData) => Promise<void> | void) =>
    adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref(orgId, COL.rfqs, id));
      assertTransition(snap.data(), from, opts.version, "rate enquiry");
      await fn(tx, snap.data()!);
    });
  const now = nowTs();
  if (action === "send") {
    requirePermission(actor, "rfq.manage");
    return run(["DRAFT", "SENT", "RESPONSES_IN"], (tx, cur) => {
      const suppliers = ((cur.suppliers ?? []) as DocumentData[]).map((s) => (s.sentAt ? s : { ...s, sentAt: now, sentVia: opts.via ?? "manual" }));
      tx.update(ref(orgId, COL.rfqs, id), { status: cur.status === "DRAFT" ? "SENT" : cur.status, suppliers, version: (cur.version ?? 1) + 1, updatedAt: now });
      log(tx, `Marked as shared with suppliers${opts.via ? ` (${opts.via})` : ""}:`);
    });
  }
  if (action === "approve_award" || action === "reject_award") {
    requireAnyPermission(actor, ["rfq.manage", "rfq.approve"]);
    if (action === "reject_award" && !opts.note) throw new ValidationError("Give a reason.", { note: "Reason is required." });
    return run(["AWARD_PENDING"], async (tx, cur) => {
      const qs = await tx.get(col(orgId, COL.supplierQuotations).where("rfqId", "==", id));
      if (action === "approve_award") {
        for (const q of qs.docs) if (q.get("status") === "RECEIVED" && ((q.get("lines") ?? []) as DocumentData[]).some((l) => (l.awardedQty ?? 0) > 0)) tx.update(q.ref, { status: "AWARDED" });
        tx.update(ref(orgId, COL.rfqs, id), { status: "AWARDED", awardApprovedById: actor.id, awardApprovedAt: now, version: (cur.version ?? 1) + 1, updatedAt: now });
      } else {
        for (const q of qs.docs) tx.update(q.ref, { lines: ((q.get("lines") ?? []) as DocumentData[]).map((l) => ({ ...l, awardedQty: 0 })) });
        tx.update(ref(orgId, COL.rfqs, id), { status: "RESPONSES_IN", awardNote: opts.note, version: (cur.version ?? 1) + 1, updatedAt: now });
      }
      log(tx, action === "approve_award" ? "Approved supplier award for" : "Rejected proposed award for");
    });
  }
  requirePermission(actor, "rfq.manage");
  if (!opts.note) throw new ValidationError("Give a reason.", { note: "Reason is required." });
  return run(action === "cancel" ? ["DRAFT", "SENT", "RESPONSES_IN", "AWARD_PENDING"] : ["AWARDED", "RESPONSES_IN", "SENT"], async (tx, cur) => {
    // A cancelled / closed enquiry no longer holds its open quantity for planning.
    const ctx = new PoTxContext(tx, orgId);
    await ctx.alloc.load(((cur.lines ?? []) as DocumentData[]).map((l) => l.requirementId));
    rfqEntries(ctx, id, cur, false);
    ctx.alloc.commit();
    tx.update(ref(orgId, COL.rfqs, id), { status: action === "cancel" ? "CANCELLED" : "CLOSED", awardNote: opts.note, version: (cur.version ?? 1) + 1, updatedAt: now });
    log(tx, action === "cancel" ? "Cancelled" : "Closed");
  });
};

type QuotationData = ReturnType<typeof quotationSchema.parse>;

/**
 * Saves a quotation (or a revision superseding the supplier's current one) inside the caller's
 * transaction. READS first (rfq, existing quotations, numbering last), then returns the writer.
 */
async function prepareQuotation(tx: Transaction, p: { orgId: string; rfqId: string; data: QuotationData; createdById: string; actorId: string | null; viaPortal: boolean }) {
  const { orgId, data } = p;
  const rfqSnap = await tx.get(ref(orgId, COL.rfqs, p.rfqId));
  const rfq = rfqSnap.data()!;
  if (!["SENT", "RESPONSES_IN", "DRAFT"].includes(rfq.status)) throw new ValidationError("Quotations can only be recorded while the enquiry is open.");
  const rfqLines = new Map(((rfq.lines ?? []) as DocumentData[]).map((l) => [l.id, l]));
  const [parties, names, settings] = await Promise.all([partiesById(orgId), itemBrandsById(orgId), getCommercialSettingsFs(orgId)]);
  const party = parties.get(data.partyId)!;
  data.lines.forEach((l, i) => {
    const rl = rfqLines.get(l.rfqLineId);
    const ib = names.get(l.itemBrandId);
    if (!rl) throw new ValidationError("Line does not belong to this enquiry.", { [`lines.${i}.rfqLineId`]: "Invalid line." });
    if (!ib || ib.itemId !== rl.itemId) throw new ValidationError("The offered brand must be for the enquired item.", { [`lines.${i}.itemBrandId`]: "Brand of a different item." });
  });
  const existing = await tx.get(col(orgId, COL.supplierQuotations).where("rfqId", "==", p.rfqId).where("partyId", "==", data.partyId));
  let revision = 1;
  const prev = data.replacesId ? existing.docs.find((d) => d.id === data.replacesId && d.get("status") === "RECEIVED") : undefined;
  if (data.replacesId) {
    if (!prev) throw new ValidationError("Only the current quotation of this supplier can be revised.");
    revision = (prev.get("revision") ?? 1) + 1;
  } else if (existing.docs.some((d) => ["RECEIVED", "AWARDED"].includes(d.get("status")))) {
    throw new ValidationError("A quotation from this supplier is already recorded. Use “Revise” to enter a revised quotation.");
  }
  const nums = await docNumbers(tx, orgId, "SQ", day(data.quoteDate)!, 1);
  const id = newId();
  const number = nums.numbers[0]!;
  const write = () => {
    nums.write();
    const now = nowTs();
    if (prev) tx.update(prev.ref, { status: "SUPERSEDED" });
    const lines = data.lines.map((l) => ({ id: newId(), rfqLineId: l.rfqLineId, itemBrandId: l.itemBrandId, itemId: names.get(l.itemBrandId)!.itemId, quantity: enc.qty(l.quantity), rate: enc.rate(l.rate), discountPct: enc.pct(l.discountPct), gstRate: enc.pct(l.gstRate), leadTimeDays: l.leadTimeDays, awardedQty: 0, remarks: l.remarks, paymentTerms: l.paymentTerms }));
    tx.create(ref(orgId, COL.supplierQuotations, id), { organizationId: orgId, viaPortal: p.viaPortal, number, rfqId: p.rfqId, partyId: data.partyId, supplierRef: data.supplierRef, quoteDate: data.quoteDate, validUntil: data.validUntil, revision, supersedesId: data.replacesId, freight: enc.money(data.freight), freightGstRate: enc.pct(data.freightGstRate), paymentTerms: data.paymentTerms, deliveryDays: data.deliveryDays, taxMode: taxModeFor(settings.stateCode, party.stateCode), status: "RECEIVED", remarks: data.remarks, advancePct: data.advancePct === null ? null : enc.pct(data.advancePct), creditDays: data.creditDays, warranty: data.warranty, paymentMilestones: data.paymentMilestones ? JSON.parse(JSON.stringify(data.paymentMilestones)) : null, createdById: p.createdById, createdAt: now, lines, lineIds: lines.map((l) => l.id) });
    const suppliers = ((rfq.suppliers ?? []) as DocumentData[]).map((s) => (s.partyId === data.partyId ? { ...s, status: "RESPONDED" } : s));
    tx.update(rfqSnap.ref, { suppliers, ...(rfq.status === "SENT" || rfq.status === "DRAFT" ? { status: "RESPONSES_IN", version: (rfq.version ?? 1) + 1 } : {}), updatedAt: now });
    const how = p.viaPortal ? " (submitted by the supplier via their quote link)" : "";
    auditTx(tx, { organizationId: orgId, actorId: p.actorId, action: data.replacesId ? "rfq.quotation_revised" : "rfq.quotation_recorded", entityType: "rfq", entityId: p.rfqId, projectId: rfq.projectId ?? null, summary: `${data.replacesId ? `Revised quotation (rev ${revision})` : "Recorded quotation"} ${number} from ${party.name} on ${rfq.number}${how}` });
  };
  return { id, number, revision, rfq, write };
}

export const recordQuotation: Api["recordQuotation"] = async (actor, input) => {
  requirePermission(actor, "rfq.manage");
  const data = parseInput(quotationSchema, input);
  const rfq = await loadRfq(actor, data.rfqId);
  if (!((rfq.suppliers ?? []) as DocumentData[]).some((s) => s.partyId === data.partyId)) throw new ValidationError("This supplier was not invited to the enquiry.", { partyId: "Not invited." });
  const out = await adminDb().runTransaction(async (tx) => {
    const p = await prepareQuotation(tx, { orgId: actor.organizationId, rfqId: data.rfqId, data, createdById: actor.id, actorId: actor.id, viaPortal: false });
    p.write();
    return p;
  });
  return { id: out.id, number: out.number, revision: out.revision } as unknown as Awaited<ReturnType<Api["recordQuotation"]>>;
};

/** Shared with the supplier portal (token checked by the caller). */
export async function persistQuotationFs(tx: Transaction, p: { orgId: string; rfqId: string; data: QuotationData; createdById: string; actorId: string | null; viaPortal: boolean }) {
  return prepareQuotation(tx, p);
}

export const markRfqSupplierShared: Api["markRfqSupplierShared"] = async (actor, rfqId, partyId, via) => {
  requirePermission(actor, "rfq.manage");
  const rfq = await loadRfq(actor, rfqId);
  if (!((rfq.suppliers ?? []) as DocumentData[]).some((s) => s.partyId === partyId)) throw new NotFoundError("Supplier");
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(actor.organizationId, COL.rfqs, rfqId));
    const cur = snap.data()!;
    const suppliers = ((cur.suppliers ?? []) as DocumentData[]).map((s) => (s.partyId === partyId && !s.sentAt ? { ...s, sentAt: nowTs(), sentVia: via.slice(0, 30) } : s));
    tx.update(snap.ref, { suppliers, ...(cur.status === "DRAFT" ? { status: "SENT", version: (cur.version ?? 1) + 1 } : {}), updatedAt: nowTs() });
  });
};

// ─────────────────────────── Comparison & award ───────────────────────────

function quotationRow(q: Doc, partyName: string, names: Awaited<ReturnType<typeof itemBrandsById>>) {
  return {
    id: q.id,
    organizationId: q.organizationId,
    viaPortal: q.viaPortal === true,
    number: q.number,
    rfqId: q.rfqId,
    partyId: q.partyId,
    supplierRef: q.supplierRef ?? null,
    quoteDate: day(q.quoteDate)!,
    validUntil: day(q.validUntil),
    revision: q.revision ?? 1,
    supersedesId: q.supersedesId ?? null,
    freight: new D(dec.money(q.freight)),
    freightGstRate: new D(dec.pct(q.freightGstRate ?? 0)),
    paymentTerms: q.paymentTerms ?? null,
    deliveryDays: q.deliveryDays ?? null,
    taxMode: q.taxMode,
    status: q.status,
    remarks: q.remarks ?? null,
    advancePct: q.advancePct === null || q.advancePct === undefined ? null : new D(dec.pct(q.advancePct)),
    creditDays: q.creditDays ?? null,
    warranty: q.warranty ?? null,
    paymentMilestones: q.paymentMilestones ?? null,
    createdById: q.createdById,
    createdAt: toDateReq(q.createdAt),
    party: { id: q.partyId, name: partyName },
    lines: ((q.lines ?? []) as DocumentData[]).map((l) => ({ id: l.id, quotationId: q.id, rfqLineId: l.rfqLineId ?? null, itemBrandId: l.itemBrandId, itemId: l.itemId, quantity: new D(dec.qty(l.quantity)), rate: new D(dec.rate(l.rate)), discountPct: new D(dec.pct(l.discountPct ?? 0)), gstRate: new D(dec.pct(l.gstRate ?? 0)), leadTimeDays: l.leadTimeDays ?? null, awardedQty: new D(dec.qty(l.awardedQty ?? 0)), remarks: l.remarks ?? null, paymentTerms: l.paymentTerms ?? null, itemBrand: { brand: { name: names.get(l.itemBrandId)?.brand.name ?? "" } } })),
  };
}

export const getRfq: Api["getRfq"] = async (actor, id) => {
  requirePermission(actor, "rfq.view");
  const r = await loadRfq(actor, id);
  const orgId = actor.organizationId;
  const [names, parties, users, proj, locs, qSnap, poSnap] = await Promise.all([itemBrandsById(orgId), partiesById(orgId), usersById(orgId), projectRefs(orgId), locationsById(orgId), col(orgId, COL.supplierQuotations).where("rfqId", "==", id).get(), col(orgId, COL.purchaseOrders).where("rfqId", "==", id).get()]);
  const items = new Map([...names.values()].map((v) => [v.itemId, v.item]));
  const user = (uid: string | null | undefined) => (uid && users.get(uid) ? { id: uid, fullName: users.get(uid)!.fullName } : null);
  const quotations = qSnap.docs
    .map((d) => quotationRow({ ...d.data(), id: d.id }, parties.get(d.get("partyId"))?.name ?? "", names))
    .sort((a, b) => a.partyId.localeCompare(b.partyId) || b.revision - a.revision);
  const today = startOfToday();
  const active = quotations.filter((q) => q.status === "RECEIVED" || q.status === "AWARDED");
  const perf = await supplierPerformance(orgId, active.map((q) => q.partyId));
  const p = proj(r.projectId);
  const rfqLines = ((r.lines ?? []) as DocumentData[]).sort((a, b) => a.lineNo - b.lineNo).map((l) => ({ id: l.id, rfqId: id, lineNo: l.lineNo, itemId: l.itemId, itemBrandId: l.itemBrandId ?? null, acceptableBrands: l.acceptableBrands ?? null, quantity: dec.qty(l.quantity), unit: l.unit, specifications: l.specifications ?? null, prLineId: null, requirementId: l.requirementId ?? null, orderedRaw: l.orderedQty ?? 0, item: { id: l.itemId, code: items.get(l.itemId)?.code ?? "", name: items.get(l.itemId)?.name ?? "Item", unit: items.get(l.itemId)?.unit ?? l.unit }, itemBrand: l.itemBrandId ? { id: l.itemBrandId, brand: { name: names.get(l.itemBrandId)?.brand.name ?? "" } } : null }));

  const comparison = rfqLines.map((line) => {
    const quotes: ComparisonQuote[] = [];
    for (const q of active) {
      const ql = q.lines.find((l) => l.rfqLineId === line.id);
      if (!ql) continue;
      const amounts = lineAmounts({ qty: dec3(ql.quantity), rate: dec4(ql.rate), discountPct: dec2(ql.discountPct), gstRate: dec2(ql.gstRate) }, q.taxMode);
      const quoteTaxable = q.lines.reduce((a, l) => a + money(lineAmounts({ qty: dec3(l.quantity), rate: dec4(l.rate), discountPct: dec2(l.discountPct) }, q.taxMode).taxable), BigInt(0));
      const freightTotal = money(lineAmounts({ qty: "1", rate: dec2(q.freight), gstRate: dec2(q.freightGstRate) }, q.taxMode).total);
      const share = quoteTaxable > BigInt(0) ? divRound(freightTotal * money(amounts.taxable), quoteTaxable) : BigInt(0);
      const landed = fmtMoney(money(amounts.total) + share);
      const pf = perf.get(q.partyId);
      quotes.push({ quotationId: q.id, quotationLineId: ql.id, partyId: q.partyId, partyName: q.party.name, quotationNumber: q.number, revision: q.revision, brand: ql.itemBrand.brand.name, itemBrandId: ql.itemBrandId, quantity: dec3(ql.quantity), rate: dec4(ql.rate), discountPct: dec2(ql.discountPct), gstRate: dec2(ql.gstRate), taxable: amounts.taxable, tax: amounts.tax, freightShare: fmtMoney(share), landedTotal: landed, landedUnit: unitRate(landed, dec3(ql.quantity)), leadTimeDays: ql.leadTimeDays ?? q.deliveryDays, terms: supplierTermsSummary(q), lineTerms: ql.paymentTerms ?? null, advancePct: q.advancePct ? dec2(q.advancePct) : null, creditDays: q.creditDays, warranty: q.warranty, validUntil: q.validUntil?.toISOString() ?? null, expired: !!q.validUntil && q.validUntil.getTime() < today.getTime(), awardedQty: dec3(ql.awardedQty), lowestRate: false, lowestLanded: false, recommended: false, reliability: { onTimePct: pf?.onTimePct ?? null, rejectionPct: pf?.rejectionPct ?? null, receipts: pf?.receipts ?? 0 } });
    }
    const rateU = (v: string) => toUnits(v, SCALE.rate);
    const effRate = (x: ComparisonQuote) => rateU(unitRate(x.taxable, x.quantity));
    const valid = quotes.filter((x) => !x.expired);
    if (quotes.length) {
      const minRate = quotes.reduce((a, b) => (effRate(b) < effRate(a) ? b : a));
      quotes.filter((x) => effRate(x) === effRate(minRate)).forEach((x) => (x.lowestRate = true));
      const minLanded = quotes.reduce((a, b) => (rateU(b.landedUnit) < rateU(a.landedUnit) ? b : a));
      quotes.filter((x) => x.landedUnit === minLanded.landedUnit).forEach((x) => (x.lowestLanded = true));
    }
    if (valid.length) [...valid].sort((a, b) => Number(rateU(a.landedUnit) - rateU(b.landedUnit)) || (b.reliability.onTimePct ?? -1) - (a.reliability.onTimePct ?? -1))[0]!.recommended = true;
    const awarded = quotes.reduce((a, x) => addQty(a, x.awardedQty), "0");
    const { orderedRaw: _o, ...plain } = line;
    return { line: plain, quotes, awarded };
  });

  const pos = poSnap.docs.map((d) => ({ id: d.id, number: d.get("number") as string, status: d.get("status") as string, total: dec.money(d.get("total")), party: { name: parties.get(d.get("partyId"))?.name ?? d.get("partyName") ?? "" } }));
  const awardedSuppliers = new Set(quotations.filter((q) => q.lines.some((l) => cmpQty(dec3(l.awardedQty), "0") > 0)).map((q) => q.partyId));
  const openQty = new Map(rfqLines.map((l) => [l.id, cmpQty(l.quantity, dec.qty(l.orderedRaw)) > 0 ? subQty(l.quantity, dec.qty(l.orderedRaw)) : "0"]));
  const canConvert = can(actor, "po.create") && ["DRAFT", "SENT", "RESPONSES_IN", "AWARDED"].includes(r.status);
  const loc = r.deliveryLocationId ? locs.get(r.deliveryLocationId) : null;
  return {
    rfq: {
      id: r.id,
      organizationId: r.organizationId,
      number: r.number,
      projectId: r.projectId ?? null,
      prId: null,
      title: r.title,
      deliveryLocationId: r.deliveryLocationId ?? null,
      deliveryAddress: r.deliveryAddress ?? null,
      requiredBy: day(r.requiredBy),
      responseDue: day(r.responseDue),
      paymentTerms: r.paymentTerms ?? null,
      freightTerms: r.freightTerms ?? null,
      taxTerms: r.taxTerms ?? null,
      validityDays: r.validityDays ?? null,
      specifications: r.specifications ?? null,
      status: r.status,
      awardNote: r.awardNote ?? null,
      awardProposedById: r.awardProposedById ?? null,
      awardProposedAt: toDate(r.awardProposedAt),
      awardApprovedById: r.awardApprovedById ?? null,
      awardApprovedAt: toDate(r.awardApprovedAt),
      version: r.version ?? 1,
      createdById: r.createdById,
      createdAt: toDateReq(r.createdAt),
      updatedAt: toDateReq(r.updatedAt),
      project: p ? { id: p.id, code: p.code, name: p.name } : null,
      pr: null,
      deliveryLocation: loc ? { id: loc.id, name: loc.name } : null,
      createdBy: user(r.createdById),
      awardProposedBy: user(r.awardProposedById),
      awardApprovedBy: user(r.awardApprovedById),
      lines: rfqLines.map(({ orderedRaw, ...l }) => ({ ...l, orderedQty: dec.qty(orderedRaw), openQty: openQty.get(l.id)! })),
      suppliers: ((r.suppliers ?? []) as DocumentData[]).map((s) => {
        const party = parties.get(s.partyId);
        return { id: s.id, rfqId: id, partyId: s.partyId, status: s.status, sentAt: toDate(s.sentAt), sentVia: s.sentVia ?? null, accessToken: s.accessToken, viewedAt: toDate(s.viewedAt), createdAt: toDateReq(s.createdAt), party: { id: s.partyId, name: party?.name ?? "", phone: party?.phone ?? null, email: party?.email ?? null, whatsappNumber: party?.whatsappNumber ?? null } };
      }),
      quotations: quotations.map((q) => ({ ...q, convertible: canConvert && ["RECEIVED", "AWARDED"].includes(q.status) && q.lines.some((l) => !!l.rfqLineId && cmpQty(openQty.get(l.rfqLineId) ?? "0", "0") > 0), freight: dec2(q.freight), freightGstRate: dec2(q.freightGstRate), lines: q.lines.map((l) => ({ ...l, quantity: dec3(l.quantity), rate: dec4(l.rate), discountPct: dec2(l.discountPct), gstRate: dec2(l.gstRate), awardedQty: dec3(l.awardedQty) })) })),
      purchaseOrders: pos,
    },
    comparison,
    can: {
      manage: can(actor, "rfq.manage") && ["DRAFT", "SENT", "RESPONSES_IN"].includes(r.status),
      send: can(actor, "rfq.manage") && ["DRAFT", "SENT", "RESPONSES_IN"].includes(r.status),
      award: can(actor, "rfq.manage") && r.status === "RESPONSES_IN",
      approveAward: r.status === "AWARD_PENDING" && (can(actor, "rfq.manage") || can(actor, "rfq.approve")),
      approveBlockedReason: null as string | null,
      createPos: can(actor, "po.create") && r.status === "AWARDED" && awardedSuppliers.size > 0 && pos.filter((x) => x.status !== "CANCELLED").length === 0,
      cancel: can(actor, "rfq.manage") && ["DRAFT", "SENT", "RESPONSES_IN", "AWARD_PENDING"].includes(r.status),
      close: can(actor, "rfq.manage") && ["AWARDED", "RESPONSES_IN", "SENT"].includes(r.status),
      convert: canConvert,
    },
    poSuppliers: [...new Set(pos.filter((x) => x.status !== "CANCELLED").map((x) => x.party.name))],
  } as unknown as Awaited<ReturnType<Api["getRfq"]>>;
};

export const proposeAward: Api["proposeAward"] = async (actor, rfqId, input) => {
  requirePermission(actor, "rfq.manage");
  const data = parseInput(awardSchema, input);
  const rfq = await loadRfq(actor, rfqId);
  if (rfq.status !== "RESPONSES_IN") throw new ValidationError("Awards can be proposed once quotations are in.");
  const orgId = actor.organizationId;
  const parties = await partiesById(orgId);
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(orgId, COL.rfqs, rfqId));
    assertTransition(snap.data(), ["RESPONSES_IN"], data.version, "rate enquiry");
    const cur = snap.data()!;
    const qs = await tx.get(col(orgId, COL.supplierQuotations).where("rfqId", "==", rfqId));
    const current = qs.docs.filter((q) => q.get("status") === "RECEIVED");
    const byLine = new Map<string, { q: (typeof current)[number]; l: DocumentData }>();
    for (const q of current) for (const l of (q.get("lines") ?? []) as DocumentData[]) byLine.set(l.id, { q, l });
    if (data.awards.some((a) => !byLine.has(a.quotationLineId))) throw new ValidationError("Award lines must belong to current quotations of this enquiry.");
    const per = new Map<string, bigint>();
    const today = startOfToday();
    const award = new Map<string, number>();
    for (const a of data.awards) {
      const { q, l } = byLine.get(a.quotationLineId)!;
      const name = parties.get(q.get("partyId"))?.name ?? "the supplier";
      if (cmpQty(a.quantity, dec.qty(l.quantity)) > 0) throw new ValidationError(`Award for ${name} exceeds the quoted quantity.`);
      const vu = day(q.get("validUntil"));
      if (cmpQty(a.quantity, "0") > 0 && vu && vu < today) throw new ValidationError(`The quotation from ${name} has expired. Ask for a revised quotation.`);
      if (l.rfqLineId) per.set(l.rfqLineId, (per.get(l.rfqLineId) ?? BigInt(0)) + qtyUnits(a.quantity));
      award.set(a.quotationLineId, enc.qty(a.quantity));
    }
    for (const l of (cur.lines ?? []) as DocumentData[]) if ((per.get(l.id) ?? BigInt(0)) > BigInt(l.quantity ?? 0)) throw new ValidationError(`Total award for line ${l.lineNo} exceeds the enquired quantity (${dec.qty(l.quantity)}).`);
    if (![...per.values()].some((v) => v > BigInt(0))) throw new ValidationError("Award a quantity on at least one line.");
    const now = nowTs();
    for (const q of qs.docs) {
      const lines = ((q.get("lines") ?? []) as DocumentData[]).map((l) => ({ ...l, awardedQty: award.get(l.id) ?? 0 }));
      const awarded = q.get("status") === "RECEIVED" && lines.some((l) => l.awardedQty > 0);
      tx.update(q.ref, { lines, ...(awarded ? { status: "AWARDED" } : {}) });
    }
    tx.update(snap.ref, { status: "AWARDED", awardNote: data.note, awardProposedById: actor.id, awardProposedAt: now, awardApprovedById: actor.id, awardApprovedAt: now, version: (cur.version ?? 1) + 1, updatedAt: now });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "rfq.award_proposed", entityType: "rfq", entityId: rfqId, projectId: cur.projectId ?? null, summary: `Awarded ${cur.number}${data.note ? ` – ${data.note}` : ""}` });
  });
};

/** PO input lines from a quotation (rates, GST, freight, terms) for the given line quantities. */
function poInputFrom(rfq: DocumentData, q: DocumentData, picks: { ql: DocumentData; rl: DocumentData | undefined; qty: string }[], expectedDate: string | null) {
  const qRow = { advancePct: q.advancePct === null || q.advancePct === undefined ? null : new D(dec.pct(q.advancePct)), creditDays: q.creditDays ?? null, paymentTerms: q.paymentTerms ?? null, paymentMilestones: q.paymentMilestones ?? null, warranty: q.warranty ?? null };
  return poSchema.parse({
    projectId: rfq.projectId ?? null,
    partyId: q.partyId,
    deliveryLocationId: rfq.deliveryLocationId ?? null,
    deliveryAddress: rfq.deliveryAddress ?? null,
    orderDate: startOfToday().toISOString().slice(0, 10),
    expectedDate,
    paymentTerms: supplierTermsSummary(qRow)?.slice(0, 500) ?? null,
    advancePct: qRow.advancePct ? dec2(qRow.advancePct) : null,
    creditDays: q.creditDays ?? null,
    warranty: q.warranty ?? null,
    paymentMilestones: q.paymentMilestones ?? undefined,
    charges: dec.money(q.freight),
    chargesGstRate: dec.pct(q.freightGstRate ?? 0),
    rfqId: rfq.id,
    lines: picks.map(({ ql, rl, qty }) => ({ itemBrandId: ql.itemBrandId, quantity: qty, rate: dec.rate(ql.rate), discountPct: dec.pct(ql.discountPct ?? 0), gstRate: String(Number(dec.pct(ql.gstRate ?? 0))), requirementId: rl && rl.itemBrandId === ql.itemBrandId ? (rl.requirementId ?? null) : null, quotationLineId: ql.id, description: ql.remarks ?? null })),
  });
}

/** After the award: one finalized PO per awarded supplier, all in one transaction. */
export const createPosFromAward: Api["createPosFromAward"] = async (actor, rfqId) => {
  requirePermission(actor, "po.create");
  const orgId = actor.organizationId;
  const r = await loadRfq(actor, rfqId);
  if (r.status !== "AWARDED") throw new ValidationError("The award must be approved first.");
  const qs = (await col(orgId, COL.supplierQuotations).where("rfqId", "==", rfqId).where("status", "==", "AWARDED").get()).docs.map((d) => ({ ...d.data(), id: d.id }) as Doc);
  const lineById = new Map(((r.lines ?? []) as DocumentData[]).map((l) => [l.id, l]));
  const builts: Awaited<ReturnType<typeof buildPoFs>>[] = [];
  for (const q of qs) {
    const picks = ((q.lines ?? []) as DocumentData[]).filter((l) => (l.awardedQty ?? 0) > 0).map((ql) => ({ ql, rl: ql.rfqLineId ? lineById.get(ql.rfqLineId) : undefined, qty: dec.qty(ql.awardedQty) }));
    if (!picks.length) continue;
    builts.push(await buildPoFs(actor, poInputFrom({ ...r, id: rfqId }, q, picks, r.requiredBy ?? null)));
  }
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref(orgId, COL.rfqs, rfqId));
    if (snap.get("status") !== "AWARDED") throw new ValidationError("The award must be approved first.");
    const existing = await tx.get(col(orgId, COL.purchaseOrders).where("rfqId", "==", rfqId));
    if (existing.docs.some((p) => p.get("status") !== "CANCELLED")) throw new ValidationError("Purchase orders were already created from this award.");
    const ctx = new PoTxContext(tx, orgId);
    const now = nowTs();
    const approved = snap.get("awardApprovedById") ? { status: "APPROVED", submittedById: snap.get("awardProposedById") ?? actor.id, submittedAt: snap.get("awardProposedAt") ?? now, approvedById: snap.get("awardApprovedById"), approvedAt: snap.get("awardApprovedAt") ?? now, statusNote: `Approved with the award of ${snap.get("number")}` } : undefined;
    const prepared = [];
    for (const b of builts) prepared.push(await preparePoCreate(ctx, actor, b, { status: approved }));
    const activate = approved ? await prepareProjectActivation(tx, orgId, actor.id, snap.get("projectId") ?? null) : () => undefined;
    const nums = await docNumbers(tx, orgId, "PO", startOfToday(), prepared.length);
    nums.write();
    ctx.commit();
    const created = prepared.map((p, i) => {
      p.write(nums.numbers[i]!);
      if (approved) auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "po.approve", entityType: "purchase_order", entityId: p.id, projectId: snap.get("projectId") ?? null, summary: `PO ${nums.numbers[i]} approved with the supplier award of ${snap.get("number")} (no second approval)` });
      return { id: p.id, number: nums.numbers[i]! };
    });
    activate();
    return created;
  });
};

/**
 * One supplier's quotation straight to a draft PO (comparison and award optional). Quantities never
 * exceed what is still open on each enquiry line across all its POs (the enquiry is locked).
 */
export const convertQuotationToPo: Api["convertQuotationToPo"] = async (actor, input) => {
  requirePermission(actor, "po.create");
  const data = parseInput(convertQuotationSchema, input);
  const orgId = actor.organizationId;
  const qSnap = await ref(orgId, COL.supplierQuotations, data.quotationId).get();
  if (!qSnap.exists || !qSnap.get("rfqId")) throw new NotFoundError("Quotation");
  const rfqId = qSnap.get("rfqId") as string;
  const r = await loadRfq(actor, rfqId);
  const names = await itemBrandsById(orgId);
  // Picks from the current figures; re-checked under the lock below.
  const choose = (rfq: DocumentData, q: DocumentData) => {
    if (rfq.status === "AWARD_PENDING") throw new ValidationError("An award is waiting to be confirmed on this enquiry. Confirm or reject it first.");
    if (!["DRAFT", "SENT", "RESPONSES_IN", "AWARDED"].includes(rfq.status)) throw new ValidationError("This enquiry is closed.");
    if (!["RECEIVED", "AWARDED"].includes(q.status)) throw new ValidationError("Only the supplier's current quotation can be ordered (this one was revised or rejected).");
    const rfqLines = new Map(((rfq.lines ?? []) as DocumentData[]).map((l) => [l.id, l]));
    const wanted = new Map((data.lines ?? []).map((l) => [l.quotationLineId, l.quantity]));
    for (const lid of wanted.keys()) if (!((q.lines ?? []) as DocumentData[]).some((l) => l.id === lid)) throw new ValidationError("A line does not belong to this quotation.");
    const open = new Map<string, number>();
    const picks: { ql: DocumentData; rl: DocumentData; qty: string }[] = [];
    for (const ql of (q.lines ?? []) as DocumentData[]) {
      const rl = ql.rfqLineId ? rfqLines.get(ql.rfqLineId) : undefined;
      if (!rl) continue;
      const left = open.get(rl.id) ?? Math.max(0, (rl.quantity ?? 0) - (rl.orderedQty ?? 0));
      const qty = wanted.has(ql.id) ? enc.qty(wanted.get(ql.id)!) : Math.min(ql.quantity ?? 0, left);
      if (qty <= 0) continue;
      if (qty > left) throw new ValidationError(`${names.get(ql.itemBrandId)?.item.name ?? "Item"}: only ${dec.qty(left)} ${rl.unit} is still open on this enquiry (already ordered ${dec.qty(rl.orderedQty ?? 0)}).`, { lines: "More than is open on the enquiry." });
      open.set(rl.id, left - qty);
      picks.push({ ql, rl, qty: dec.qty(qty) });
    }
    if (!picks.length) throw new ValidationError("Nothing left to order from this quotation — the enquiry quantities are already on purchase orders.");
    return picks;
  };
  const q0 = qSnap.data()!;
  const picks0 = choose(r, q0);
  const today = startOfToday();
  const byDays = q0.deliveryDays !== null && q0.deliveryDays !== undefined ? new Date(today.getTime() + q0.deliveryDays * 86_400_000).toISOString().slice(0, 10) : null;
  const built = await buildPoFs(actor, poInputFrom(r, q0, picks0, data.expectedDate ?? byDays ?? r.requiredBy ?? null));
  return adminDb().runTransaction(async (tx) => {
    const ctx = new PoTxContext(tx, orgId);
    await ctx.loadRfqs([rfqId]);
    const rfq = ctx.rfqs.get(rfqId)!.data;
    const qNow = (await tx.get(qSnap.ref)).data()!;
    const picks = choose(rfq, qNow);
    if (picks.length !== picks0.length || picks.some((p, i) => p.ql.id !== picks0[i]!.ql.id || p.qty !== picks0[i]!.qty)) throw new ValidationError("Someone else just ordered from this enquiry. Reload and try again.");
    const p = await preparePoCreate(ctx, actor, built);
    const nums = await docNumbers(tx, orgId, "PO", today, 1);
    nums.write();
    const allOrdered = ((rfq.lines ?? []) as DocumentData[]).every((l) => (l.orderedQty ?? 0) >= (l.quantity ?? 0));
    if (allOrdered && rfq.status !== "AWARDED") Object.assign(rfq, { status: "AWARDED", awardNote: "Ordered directly from the quotation(s)" });
    ctx.rfqs.get(rfqId)!.changed = true;
    ctx.commit();
    const add = new Map(picks.map((x) => [x.ql.id, enc.qty(x.qty)]));
    tx.update(qSnap.ref, { lines: ((qNow.lines ?? []) as DocumentData[]).map((l) => (add.has(l.id) ? { ...l, awardedQty: (l.awardedQty ?? 0) + add.get(l.id)! } : l)), status: "AWARDED" });
    p.write(nums.numbers[0]!);
    const party = (await partiesById(orgId)).get(qNow.partyId);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "rfq.quotation_ordered", entityType: "rfq", entityId: rfqId, projectId: rfq.projectId ?? null, summary: `Created PO ${nums.numbers[0]} directly from ${party?.name ?? "supplier"}'s quotation ${qNow.number} on ${rfq.number}` });
    return { id: p.id, number: nums.numbers[0]! };
  });
};

export const listRfqs: Api["listRfqs"] = async (actor, raw) => {
  requirePermission(actor, "rfq.view");
  const q = rfqListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const [snap, visible, proj, qSnap] = await Promise.all([q.projectId ? col(orgId, COL.rfqs).where("projectId", "==", q.projectId).get() : col(orgId, COL.rfqs).get(), scopeFilter(actor), projectRefs(orgId), col(orgId, COL.supplierQuotations).where("status", "in", ["RECEIVED", "AWARDED"]).get()]);
  const quoteCount = new Map<string, number>();
  for (const d of qSnap.docs) quoteCount.set(d.get("rfqId"), (quoteCount.get(d.get("rfqId")) ?? 0) + 1);
  const base = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as Doc).filter((d) => visible(d.projectId));
  const rows = base.filter((d) => (!q.status || d.status === q.status) && (!q.q || has(d.number, q.q) || has(d.title, q.q))).sort((a, b) => toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime());
  const byStatus: Record<string, number> = {};
  for (const d of base) byStatus[d.status] = (byStatus[d.status] ?? 0) + 1;
  return {
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    query: q,
    rows: rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize).map((d) => {
      const p = proj(d.projectId);
      return { id: d.id, number: d.number, title: d.title, status: d.status, projectId: d.projectId ?? null, requiredBy: day(d.requiredBy), responseDue: day(d.responseDue), createdAt: toDateReq(d.createdAt), project: p ? { id: p.id, code: p.code } : null, _count: { lines: (d.lines ?? []).length, suppliers: (d.suppliers ?? []).length, quotations: quoteCount.get(d.id) ?? 0 } };
    }),
    byStatus,
  } as unknown as Awaited<ReturnType<Api["listRfqs"]>>;
};

export const rfqAccess: Api["rfqAccess"] = async (actor, id): Promise<EntityAccess | null> => {
  if (!can(actor, "rfq.view")) return null;
  const snap = await ref(actor.organizationId, COL.rfqs, id).get();
  if (!snap.exists || !(await scopeFilter(actor))(snap.get("projectId"))) return null;
  return { projectId: snap.get("projectId") ?? null, label: snap.get("number"), canView: true, canUpload: can(actor, "rfq.manage"), locked: ["AWARDED", "CLOSED", "CANCELLED"].includes(snap.get("status")) };
};

export const quotationAccess: Api["quotationAccess"] = async (actor, id): Promise<EntityAccess | null> => {
  if (!can(actor, "rfq.view")) return null;
  const q = await ref(actor.organizationId, COL.supplierQuotations, id).get();
  if (!q.exists || !q.get("rfqId")) return null;
  const r = await ref(actor.organizationId, COL.rfqs, q.get("rfqId")).get();
  if (!r.exists || !(await scopeFilter(actor))(r.get("projectId"))) return null;
  const party = (await partiesById(actor.organizationId)).get(q.get("partyId"));
  return { projectId: r.get("projectId") ?? null, label: `${q.get("number")} (${party?.name ?? ""})`, canView: true, canUpload: can(actor, "rfq.manage"), locked: ["AWARDED", "CLOSED", "CANCELLED"].includes(r.get("status")) };
};

export { RFQ_LIVE };
