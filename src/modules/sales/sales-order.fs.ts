import "server-only";
import { FieldValue, type DocumentData, type Transaction } from "firebase-admin/firestore";
import type { z } from "zod";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, by, claimUnique, col, newId, nowTs, paginate, ref, releaseUnique, str, toDate, toDateReq } from "@/lib/firebase/store";
import { addQty, cmpQty, subQty, taxModeFor } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { isSuperAdmin, parseInput, requireAnyPermission, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import {
  CONFIRMED_SO,
  assertProjectUsableFs,
  assertProjectVisibleFs,
  assertTransition,
  dec,
  enc,
  getCommercialSettingsFs,
  itemBrandsById,
  notifyTx,
  partiesById,
  prepareDeliveryRefresh,
  projectRefs,
  requiredScopeFilter,
  superAdminIds,
  type PartyView,
} from "@/modules/commercial/core.fs";
import { computeMilestones, validateSchedule, type MilestoneInput } from "@/modules/commercial/payment-terms";
import { priceDocument } from "@/modules/commercial/pricing";
import { StockPosting } from "@/modules/inventory/engine.fs";
import { queueAutoReservations } from "@/modules/inventory/reservations.fs";
import { prepareRequirementSync } from "@/modules/planning/requirements.fs";
import { startOfToday } from "@/modules/tasks/rules";
import { dayOf, decM, decP, decQ, decR, loadClientFs, milestoneDocs, partySelect, readClientPo, soQtyByLineFs, userRefs, type D } from "./fs-shared";
import { BILL_TO_REGISTERED, SHIP_TO_MANUAL, addressLine, canBill, canDeliver, defaultAddressIds, registeredSnapshot, snapshotFrom, snapshotOfAddress, type AddressSnapshot } from "@/modules/parties/addresses";
import type { Api } from "./sales-order.types";
import { applyExtraDiscount, orderInstallAmount, soAmendmentSchema, soListQuerySchema, soSchema, type ExtraDiscount } from "./sales-order.shared";

/**
 * Sales orders on Firestore — `salesOrders/{id}` (SalesOrder + embedded `lines[]` SoLine +
 * `milestones[]` PaymentMilestone) and `soAmendments/{id}` (SoAmendmentRequest).
 *
 * Extra fields other modules rely on: `partyName`, `projectCode`, `materialItemBrandIds[]`
 * (MATERIAL lines' item–brands), `milestoneIds[]`. Line `deliveredQty` is written only by
 * core.fs `prepareDeliveryRefresh` (stock / challan / receipt transactions).
 *
 * Confirming an order (one step) runs in ONE transaction: version-guarded status change,
 * client-PO ceiling re-check (contract + its orders read → locked), requirement re-sync,
 * automatic reservation of free warehouse stock, delivery refresh (material already at site)
 * and project activation. Only the Super Admin amends / closes / cancels a confirmed order.
 */

type SoData = z.output<typeof soSchema>;
const EDITABLE = ["DRAFT", "REJECTED"] as const;
const LOCKED = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED"] as const;
const PENDING_GUARD = "so_amendment_pending";

const soRef = (orgId: string, id: string) => ref(orgId, COL.salesOrders, id);

type BuiltLine = { id: string | null; lineNo: number; clientPoLineId: string | null; itemBrandId: string | null; itemId: string | null; allowedItemBrandIds: string[]; kind: "MATERIAL" | "SERVICE" | "INSTALLATION"; description: string; part: string | null; hsnSac: string | null; unit: string; quantity: string; rate: string; discountPct: string; itemDiscountPct: string; gstRate: string; taxable: string; taxAmount: string; total: string; installBasis: "PERCENT" | "PER_UNIT" | "ORDER_PERCENT" | null; installValue: string | null };

/**
 * Bill-to / ship-to of an order, frozen as snapshots. A chosen address must be an active address of THIS client
 * that can serve the role; an address the order already uses keeps its stored snapshot even if it has since been
 * made inactive (an amendment need not re-pick it). With no choice given, the client's defaults apply.
 */
/** Billing method of a stored order (orders made before it existed bill by delivery). */
export const billingMethodOf = (so: DocumentData | undefined | null): "DELIVERY" | "TERMS" => (so?.billingMethod === "TERMS" ? "TERMS" : "DELIVERY");

function resolveSoAddresses(party: PartyView, data: Pick<SoData, "billToAddressId" | "shipToAddressId" | "deliveryAddress">, current?: DocumentData) {
  const defaults = defaultAddressIds(party.addresses);
  const pick = (id: string, role: "billTo" | "shipTo"): AddressSnapshot => {
    const field = role === "billTo" ? "billToAddressId" : "shipToAddressId";
    const kept = snapshotFrom(current?.[role]);
    if (kept?.addressId === id) {
      const a = party.addresses.find((x) => x.id === id);
      if (!a || a.status !== "ACTIVE") return kept;
    }
    const a = party.addresses.find((x) => x.id === id);
    if (!a) throw new ValidationError("That address is not in this client's address book.", { [field]: "Not this client's address." });
    if (a.status !== "ACTIVE") throw new ValidationError(`The address "${a.label}" is inactive. Choose another or re-activate it on the client.`, { [field]: "Inactive address." });
    if (role === "billTo" && !canBill(a)) throw new ValidationError(`"${a.label}" is a delivery-only address and cannot be billed to.`, { [field]: "Delivery-only address." });
    if (role === "shipTo" && !canDeliver(a)) throw new ValidationError(`"${a.label}" is a billing-only address and cannot be delivered to.`, { [field]: "Billing-only address." });
    return snapshotOfAddress(a);
  };
  const billChoice = data.billToAddressId ?? defaults.billTo ?? BILL_TO_REGISTERED;
  const billTo = billChoice === BILL_TO_REGISTERED ? registeredSnapshot(party) : pick(billChoice, "billTo");
  const shipChoice = data.shipToAddressId ?? defaults.shipTo ?? SHIP_TO_MANUAL;
  const shipTo = shipChoice === SHIP_TO_MANUAL ? null : pick(shipChoice, "shipTo");
  return {
    billToAddressId: billTo.addressId,
    billTo,
    shipToAddressId: shipTo?.addressId ?? null,
    shipTo,
    // The one-line delivery address other screens show: the chosen book address, else what was typed.
    deliveryAddress: shipTo ? `${shipTo.name}, ${addressLine(shipTo)}` : data.deliveryAddress,
  };
}

/** sales-order.buildSo — validates, prices and resolves the lines; client-PO ceiling (reads the contract + its orders in `tx`). */
async function buildSoFs(tx: Transaction | null, actor: Actor, data: SoData, excludeSoId?: string, current?: DocumentData) {
  const orgId = actor.organizationId;
  const party = await loadClientFs(actor, data.partyId);
  const addresses = resolveSoAddresses(party, data, current);
  const settings = await getCommercialSettingsFs(orgId);
  let cpo: D | null = null;
  if (data.clientPoId) {
    const c = await readClientPo(tx, orgId, data.clientPoId);
    if (!c || c.status !== "ACTIVE") throw new ValidationError("Choose an approved (active) client PO.", { clientPoId: "Not active." });
    if (c.projectId !== data.projectId || c.partyId !== data.partyId) throw new ValidationError("The client PO belongs to another project or client.", { clientPoId: "Different project / client." });
    cpo = c;
  }
  // Place of supply: the linked client PO's when it sets one, else the bill-to state (the GSTIN the bill is raised
  // on, so the client can take the credit), else the client's registered state. It decides CGST + SGST or IGST.
  const placeOfSupply: string | null = cpo?.placeOfSupply ?? addresses.billTo.stateCode ?? party.stateCode;
  const mode = taxModeFor(settings.stateCode, placeOfSupply);
  const ibMap = await itemBrandsById(orgId);
  const cpoLines = new Map(((cpo?.lines ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
  const resolved = data.lines.map((l0, i) => {
    let l = l0;
    const f = (k: string) => `lines.${i}.${k}`;
    // Allowed brands: every one must be an active brand of the same item; the first also fills itemBrandId.
    let allowed = [...new Set(l.allowedItemBrandIds?.length ? l.allowedItemBrandIds : l.itemBrandId ? [l.itemBrandId] : [])];
    if (allowed.length) l = { ...l, itemBrandId: allowed[0]! };
    for (const id of allowed) {
      const ib = ibMap.get(id);
      if (!ib) throw new ValidationError("Item–brand not found.", { [f("itemBrandId")]: "Not found." });
      if (ib.item.status !== "ACTIVE" || ib.brand.status !== "ACTIVE") throw new ValidationError(`${ib.item.name} (${ib.brand.name}) is inactive.`, { [f("itemBrandId")]: "Inactive." });
      if (ib.itemId !== ibMap.get(allowed[0]!)!.itemId) throw new ValidationError("All brands ticked on a line must belong to the same item.", { [f("itemBrandId")]: "Brands of different items." });
    }
    if (l.clientPoLineId && !cpoLines.has(l.clientPoLineId)) throw new ValidationError("A line does not belong to the selected client PO.", { [f("clientPoLineId")]: "Not on this client PO." });
    const kind = l.kind ?? (l.itemBrandId ? "MATERIAL" : "SERVICE");
    if (kind === "MATERIAL" && !l.itemBrandId) throw new ValidationError("Pick the item and tick at least one brand for material lines (they drive material planning), or mark the line as a service / installation.", { [f("itemBrandId")]: "Pick the material and its brands." });
    if (kind !== "MATERIAL") {
      l = { ...l, itemBrandId: null };
      allowed = [];
    }
    const ib = l.itemBrandId ? ibMap.get(l.itemBrandId) : undefined;
    const cl = l.clientPoLineId ? cpoLines.get(l.clientPoLineId) : undefined;
    const description = l.description ?? (ib ? (allowed.length > 1 ? ib.item.name : `${ib.item.name} – ${ib.brand.name}`) : (cl?.description as string | undefined)) ?? null;
    const unit = l.unit ?? ib?.item.unit ?? (cl?.unit as string | undefined) ?? null;
    if (!description) throw new ValidationError("Pick an item or describe the line.", { [f("description")]: "Required." });
    if (!unit) throw new ValidationError("Give the unit for this line.", { [f("unit")]: "Required." });
    const install = kind === "INSTALLATION" && l.installBasis && l.installValue ? { installBasis: l.installBasis, installValue: l.installValue } : { installBasis: null, installValue: null };
    return { ...l, ...install, itemId: ib?.itemId ?? null, allowedItemBrandIds: allowed, kind, description, unit, part: install.installBasis === "ORDER_PERCENT" ? null : (l.part ?? null), hsnSac: l.hsnSac ?? ib?.item.hsnCode ?? (cl?.hsnSac as string | null | undefined) ?? null };
  });
  // Extra discount on the order total: each line's applied discount is always worked out here from its own
  // discount and the extra discount (never trusted from the client). Without one, the line discount is as given.
  const extra: ExtraDiscount | null = data.extraDiscount && Number(data.extraDiscount.value) > 0 ? { mode: data.extraDiscount.mode, value: String(Number(data.extraDiscount.value)) } : null;
  for (const l of resolved) l.itemDiscountPct = extra ? l.itemDiscountPct : l.discountPct;
  if (extra) {
    const applied = applyExtraDiscount(resolved, extra);
    if (applied.error) throw new ValidationError(applied.error, { extraDiscount: applied.error });
    resolved.forEach((l, i) => {
      if (l.installBasis !== "ORDER_PERCENT") l.discountPct = applied.pcts[i]!;
    });
  }
  // Order-level installation: at most one line; its amount is always recalculated here from the other lines.
  const orderInstall = resolved.filter((l) => l.installBasis === "ORDER_PERCENT");
  if (orderInstall.length > 1) throw new ValidationError("Only one order-level installation charge is allowed.", { lines: "Only one order-level installation charge." });
  for (const l of orderInstall) {
    if (Number(l.installValue) > 100) throw new ValidationError("The installation % must be 100 or less.", { orderInstall: "100 or less." });
    Object.assign(l, { quantity: "1", discountPct: "0", itemDiscountPct: "0", rate: orderInstallAmount(resolved, l.installValue!) });
  }
  if (cpo) {
    const others = await soQtyByLineFs(tx, orgId, cpo.id, excludeSoId);
    const mine = new Map<string, string>();
    for (const l of resolved) if (l.clientPoLineId) mine.set(l.clientPoLineId, addQty(mine.get(l.clientPoLineId) ?? "0", l.quantity));
    for (const [lineId, qty] of mine) {
      const cl = cpoLines.get(lineId)!;
      const used = others.get(lineId) ?? "0";
      const cq = dec.qty(cl.quantity);
      if (cmpQty(addQty(used, qty), cq) > 0) {
        const left = cmpQty(cq, used) > 0 ? subQty(cq, used) : "0";
        throw new ValidationError(`Client PO line ${cl.lineNo} (${cl.description}): only ${left} ${cl.unit} is left to order (contract ${cq}, already on other sales orders ${used}).`, { lines: `Over the client PO quantity on line ${cl.lineNo}.` });
      }
    }
  }
  const priced = priceDocument(resolved, mode, {});
  const header = {
    projectId: data.projectId,
    partyId: party.id,
    partyName: party.name,
    clientPoId: data.clientPoId,
    orderDate: data.orderDate,
    deliveryDate: data.deliveryDate,
    ...addresses,
    deliverySchedule: data.deliverySchedule,
    billingSchedule: data.billingSchedule,
    paymentTerms: data.paymentTerms ?? (party.paymentTermsDays !== null ? `${party.paymentTermsDays} days from invoice` : null),
    notes: data.notes,
    extraDiscount: extra,
    billingMethod: data.billingMethod ?? billingMethodOf(current),
    placeOfSupply,
    taxMode: mode,
    taxable: priced.totals.taxable,
    taxAmount: priced.totals.tax,
    total: priced.totals.total,
  };
  const lines: BuiltLine[] = priced.lines.map((l, i) => ({ id: l.id, lineNo: i + 1, clientPoLineId: l.clientPoLineId, itemBrandId: l.itemBrandId, itemId: l.itemId, allowedItemBrandIds: l.allowedItemBrandIds, kind: l.kind, description: l.description, part: l.part, hsnSac: l.hsnSac, unit: l.unit, quantity: l.quantity, rate: l.rate, discountPct: l.discountPct, itemDiscountPct: l.itemDiscountPct, gstRate: l.gstRate, taxable: l.amounts.taxable, taxAmount: l.amounts.tax, total: l.amounts.total, installBasis: l.installBasis, installValue: l.installValue }));
  /** Item of a stored line (older lines have no itemId: look it up from their brand). */
  const itemOf = (old: DocumentData) => (old.itemId as string | undefined) ?? (old.itemBrandId ? (ibMap.get(old.itemBrandId)?.itemId ?? null) : null);
  return { header, lines, party, itemOf };
}

/** Header strings → stored fields. */
function headerDoc(h: Awaited<ReturnType<typeof buildSoFs>>["header"]) {
  return { ...h, taxable: enc.money(h.taxable), taxAmount: enc.money(h.taxAmount), total: enc.money(h.total) };
}

/**
 * sales-order.applyLines — new line set matched by id; delivered lines keep their history and can
 * neither drop below the delivered quantity nor change item, nor be removed.
 */
function applyLinesFs(before: DocumentData[], lines: BuiltLine[], itemOf: (old: DocumentData) => string | null): DocumentData[] {
  const existing = new Map(before.map((l) => [l.id as string, l]));
  const kept = new Set<string>();
  const out = lines.map((l) => {
    const old = l.id ? existing.get(l.id) : undefined;
    if (l.id && !old) throw new ValidationError("A line does not belong to this sales order.");
    if (old) {
      kept.add(old.id);
      const delivered = dec.qty(old.deliveredQty ?? 0);
      if (cmpQty(l.quantity, delivered) < 0) throw new ValidationError(`Line ${l.lineNo}: quantity cannot be below what was already delivered (${delivered}).`, { [`lines.${l.lineNo - 1}.quantity`]: `Minimum ${delivered}.` });
      // Brands may change (any allowed brand can go to site); the item itself may not once delivered.
      if (itemOf(old) !== l.itemId && cmpQty(delivered, "0") > 0) throw new ValidationError(`Line ${l.lineNo}: the item of a delivered line cannot change.`);
    }
    return lineDoc(l, old);
  });
  for (const old of before) {
    if (kept.has(old.id)) continue;
    if ((old.deliveredQty ?? 0) > 0) throw new ValidationError(`Line ${old.lineNo} has deliveries and cannot be removed. Reduce it to the delivered quantity instead.`);
  }
  return out;
}

function lineDoc(l: BuiltLine, old?: DocumentData) {
  return {
    id: old?.id ?? l.id ?? newId(),
    lineNo: l.lineNo,
    clientPoLineId: l.clientPoLineId,
    itemBrandId: l.itemBrandId,
    itemId: l.itemId,
    allowedItemBrandIds: l.allowedItemBrandIds,
    kind: l.kind,
    description: l.description,
    part: l.part,
    hsnSac: l.hsnSac,
    unit: l.unit,
    quantity: enc.qty(l.quantity),
    rate: enc.rate(l.rate),
    discountPct: enc.pct(l.discountPct),
    itemDiscountPct: enc.pct(l.itemDiscountPct),
    gstRate: enc.pct(l.gstRate),
    taxable: enc.money(l.taxable),
    taxAmount: enc.money(l.taxAmount),
    total: enc.money(l.total),
    installBasis: l.installBasis,
    installValue: l.installValue,
    deliveredQty: old?.deliveredQty ?? 0,
    returnedQty: old?.returnedQty ?? 0,
    invoicedQty: old?.invoicedQty ?? 0,
  };
}

const derived = (lines: DocumentData[], milestones: DocumentData[]) => ({
  materialItemBrandIds: [...new Set(lines.filter((l) => l.kind === "MATERIAL" && l.itemBrandId).map((l) => l.itemBrandId as string))],
  milestoneIds: milestones.map((m) => m.id as string),
});

/** milestone-billing.writeSoMilestonesTx on Firestore: validated schedule → embedded docs. */
export function soMilestoneDocs(total: string, milestones: MilestoneInput[]) {
  // May cover only part of the order (e.g. 30% advance + 20% on drawings; the rest is billed by running bills).
  const errors = milestones.length ? validateSchedule(total, milestones, { requireFull: false }) : [];
  if (errors.length) throw new ValidationError(errors[0]!, { milestones: errors.join(" ") });
  return milestoneDocs(computeMilestones(total, milestones).rows, newId);
}

/** Stored milestone → MilestoneInput (to re-base a percentage schedule on a new total). */
const toMilestoneInput = (m: DocumentData): MilestoneInput => ({ label: m.label, basis: m.basis === "AMOUNT" ? "AMOUNT" : "PERCENT", value: m.basis === "AMOUNT" ? dec.money(m.amount) : dec.rate(m.percent ?? 0), trigger: m.trigger, dueDate: m.dueDate ?? null, days: m.days ?? null, note: m.note ?? null, scope: m.scope === "TOTAL" ? "TOTAL" : "PER_ITEM" });

// ─────────────────────────── Create (also used by quotation → SO) ───────────────────────────

/**
 * READ phase of creating a draft SO inside the caller's transaction. Allocates the number LAST
 * (no reads may follow). Returns the WRITE-phase function and the new order's id / number / total.
 */
export async function prepareSalesOrderCreate(tx: Transaction, actor: Actor, input: unknown, projectCode: string, auditSuffix = "", opts: { milestones?: MilestoneInput[]; validateSchedule?: boolean } = {}) {
  const data = parseInput(soSchema, input);
  const { header, lines, party } = await buildSoFs(tx, actor, data);
  const ms = opts.milestones ?? (data.milestones as MilestoneInput[] | undefined) ?? [];
  const milestones = !ms.length ? [] : opts.validateSchedule === false ? milestoneDocs(computeMilestones(header.total, ms).rows, newId) : soMilestoneDocs(header.total, ms);
  const number = await allocateDocNumber(tx, actor.organizationId, "SO", new Date(`${header.orderDate}T00:00:00.000Z`));
  const id = newId();
  const now = nowTs();
  const lineDocs = lines.map((l) => lineDoc(l));
  const doc = { organizationId: actor.organizationId, number, ...headerDoc(header), projectCode, revision: 0, status: "DRAFT", statusNote: null, version: 1, createdById: actor.id, submittedById: null, submittedAt: null, approvedById: null, approvedAt: null, createdAt: now, updatedAt: now, lines: lineDocs, milestones, ...derived(lineDocs, milestones) };
  return {
    id,
    number,
    total: header.total,
    write: () => {
      tx.create(soRef(actor.organizationId, id), doc);
      auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "so.created", entityType: "sales_order", entityId: id, projectId: data.projectId, summary: `Created sales order ${number} for ${party.name} (${projectCode}) – ₹${header.total}${auditSuffix}` });
    },
  };
}

/** Allowed brands of a stored line (older lines: just their one brand). */
const allowedOf = (l: DocumentData): string[] => (Array.isArray(l.allowedItemBrandIds) && l.allowedItemBrandIds.length ? (l.allowedItemBrandIds as string[]) : l.itemBrandId ? [l.itemBrandId as string] : []);

/** Stored extra discount → { mode, value }, or null (older orders have none). */
function extraDiscountOf(v: unknown): ExtraDiscount | null {
  const x = v as { mode?: unknown; value?: unknown } | null | undefined;
  return x && (x.mode === "PERCENT" || x.mode === "AMOUNT") && Number(x.value) > 0 ? { mode: x.mode, value: String(x.value) } : null;
}

function soRow(d: D) {
  return {
    id: d.id,
    organizationId: d.organizationId,
    number: d.number,
    projectId: d.projectId,
    partyId: d.partyId,
    clientPoId: str(d.clientPoId),
    orderDate: toDateReq(d.orderDate),
    deliveryDate: toDate(d.deliveryDate),
    deliveryAddress: str(d.deliveryAddress),
    billToAddressId: str(d.billToAddressId),
    shipToAddressId: str(d.shipToAddressId),
    /** Frozen bill-to; older orders have none (the PDF then falls back to the client's registered address). */
    billTo: snapshotFrom(d.billTo),
    shipTo: snapshotFrom(d.shipTo),
    deliverySchedule: str(d.deliverySchedule),
    billingSchedule: str(d.billingSchedule),
    paymentTerms: str(d.paymentTerms),
    extraDiscount: extraDiscountOf(d.extraDiscount),
    taxMode: d.taxMode,
    placeOfSupply: str(d.placeOfSupply),
    billingMethod: billingMethodOf(d),
    taxable: decM(d.taxable),
    taxAmount: decM(d.taxAmount),
    total: decM(d.total),
    revision: d.revision ?? 0,
    status: d.status,
    statusNote: str(d.statusNote),
    notes: str(d.notes),
    version: d.version ?? 1,
    createdById: d.createdById,
    submittedById: str(d.submittedById),
    submittedAt: toDate(d.submittedAt),
    approvedById: str(d.approvedById),
    approvedAt: toDate(d.approvedAt),
    createdAt: toDateReq(d.createdAt),
    updatedAt: toDateReq(d.updatedAt),
  };
}

export const createSalesOrder: Api["createSalesOrder"] = async (actor, input) => {
  requirePermission(actor, "so.manage");
  const data = parseInput(soSchema, input);
  const project = await assertProjectUsableFs(actor, data.projectId);
  const r = await adminDb().runTransaction(async (tx) => {
    const p = await prepareSalesOrderCreate(tx, actor, data, project.code);
    p.write();
    return p;
  });
  const snap = await soRef(actor.organizationId, r.id).get();
  return soRow({ ...snap.data()!, id: r.id }) as unknown as Awaited<ReturnType<Api["createSalesOrder"]>>;
};

/** Read helper for loaders: the SO if visible to the actor (required project scope). */
async function loadScoped(actor: Actor, id: string): Promise<D> {
  const snap = await soRef(actor.organizationId, id).get();
  if (!snap.exists) throw new NotFoundError("Sales order");
  const visible = await requiredScopeFilter(actor);
  if (!visible(snap.get("projectId"))) throw new NotFoundError("Sales order");
  return { ...snap.data()!, id: snap.id };
}

export const updateSalesOrder: Api["updateSalesOrder"] = async (actor, id, version, input) => {
  requirePermission(actor, "so.manage");
  const data = parseInput(soSchema, input);
  const before = await loadScoped(actor, id);
  if ((LOCKED as readonly string[]).includes(before.status) || before.status === "CLOSED") throw new ForbiddenError("This sales order is approved and locked. Raise an amendment request; a Super Admin will review it.");
  if (!(EDITABLE as readonly string[]).includes(before.status)) throw new ValidationError("Only draft or rejected sales orders can be edited.");
  if (data.projectId !== before.projectId) throw new ValidationError("A sales order cannot move to another project.", { projectId: "Cannot change." });
  await assertProjectUsableFs(actor, data.projectId);
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(soRef(actor.organizationId, id));
    assertTransition(snap.data(), EDITABLE, version, "sales order");
    const cur = snap.data()!;
    const { header, lines, itemOf } = await buildSoFs(tx, actor, data, id, cur);
    const lineDocs = applyLinesFs(cur.lines ?? [], lines, itemOf);
    let milestones = (cur.milestones ?? []) as DocumentData[];
    if (data.milestones !== undefined) milestones = soMilestoneDocs(header.total, data.milestones as MilestoneInput[]);
    else if (milestones.length && milestones.every((m) => m.basis === "PERCENT")) milestones = soMilestoneDocs(header.total, milestones.map(toMilestoneInput)).map((m, i) => ({ ...m, id: milestones[i]!.id }));
    tx.update(soRef(actor.organizationId, id), { ...headerDoc(header), status: "DRAFT", statusNote: null, lines: lineDocs, milestones, ...derived(lineDocs, milestones), version: FieldValue.increment(1), updatedAt: nowTs() });
    auditTx(tx, { organizationId: actor.organizationId, actorId: actor.id, action: "so.updated", entityType: "sales_order", entityId: id, projectId: before.projectId, summary: `Edited sales order ${before.number} – ₹${header.total}` });
  });
};

// ─────────────────────────── Workflow ───────────────────────────

/** ACTIVE reservations made for this order (released when it is cancelled / closed). */
async function soReservations(tx: Transaction, orgId: string, soId: string) {
  return (await tx.get(col(orgId, COL.stockReservations).where("soId", "==", soId).where("status", "==", "ACTIVE"))).docs.map((d) => d.id);
}

/** Pending amendment requests of an order → WITHDRAWN (READ phase; returns writer). */
async function prepareWithdrawPending(tx: Transaction, orgId: string, soId: string, note: string) {
  const pending = await tx.get(col(orgId, COL.soAmendments).where("soId", "==", soId).where("status", "==", "PENDING"));
  return () => {
    for (const d of pending.docs) tx.update(d.ref, { status: "WITHDRAWN", decisionNote: note, decidedAt: nowTs() });
    if (!pending.empty) releaseUnique(tx, orgId, PENDING_GUARD, soId);
  };
}

const materialLinesOf = (lines: DocumentData[]) => lines.filter((l) => l.kind === "MATERIAL" && l.itemBrandId).map((l) => ({ itemBrandId: l.itemBrandId as string, quantity: (l.quantity ?? 0) as number, brands: allowedOf(l) }));

/** Re-checks the client-PO ceiling for an order at confirmation time (contract + its orders locked). */
async function recheckCeiling(tx: Transaction, orgId: string, so: D) {
  if (!so.clientPoId) return;
  const cpo = await readClientPo(tx, orgId, so.clientPoId);
  const others = await soQtyByLineFs(tx, orgId, so.clientPoId, so.id);
  for (const l of (so.lines ?? []) as DocumentData[]) {
    if (!l.clientPoLineId) continue;
    const c = ((cpo?.lines ?? []) as DocumentData[]).find((x) => x.id === l.clientPoLineId);
    if (!c) continue;
    if (cmpQty(addQty(others.get(c.id) ?? "0", dec.qty(l.quantity)), dec.qty(c.quantity)) > 0) throw new ValidationError(`Line ${l.lineNo} now exceeds what is left on client PO line ${c.lineNo}. Reject it so the quantity can be corrected.`);
  }
}

export const salesOrderAction: Api["salesOrderAction"] = async (actor, id, action, opts) => {
  const so = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const log = (tx: Transaction, verb: string, extra = "") => auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `so.${action}`, entityType: "sales_order", entityId: id, projectId: so.projectId, summary: `${verb} sales order ${so.number}${extra}${opts.note ? ` – ${opts.note}` : ""}` });
  const need = (cond: unknown, msg: string) => {
    if (!cond) throw new ValidationError(msg, { note: msg });
  };
  const today = startOfToday();
  switch (action) {
    case "submit":
    case "approve":
    case "reject": {
      requireAnyPermission(actor, ["so.manage", "so.approve"], "You do not have permission to confirm sales orders.");
      if (action === "reject") need(opts.note, "Give a reason for returning the order.");
      await adminDb().runTransaction(async (tx) => {
        const snap = await tx.get(soRef(orgId, id));
        const cur = { ...snap.data()!, id } as D;
        if (action === "reject") {
          assertTransition(cur, ["PENDING_APPROVAL"], opts.version, "sales order");
          tx.update(soRef(orgId, id), { status: "REJECTED", statusNote: opts.note ?? null, version: FieldValue.increment(1), updatedAt: nowTs() });
          log(tx, "Rejected");
          return;
        }
        // Simplified workflow: "Finalize" (submit) confirms in one step; "approve" confirms legacy PENDING_APPROVAL orders.
        assertTransition(cur, action === "submit" ? EDITABLE : ["PENDING_APPROVAL"], opts.version, "sales order");
        await recheckCeiling(tx, orgId, cur);
        const now = nowTs();
        const after = { ...cur, status: "APPROVED", approvedById: actor.id, approvedAt: now, statusNote: null, ...(action === "submit" ? { submittedById: actor.id, submittedAt: now } : {}) };
        const overrides = new Map([[id, after]]);
        const stock = new StockPosting(tx, orgId, actor.id, today);
        await queueAutoReservations(tx, stock, orgId, so.projectId, { soId: id, extraLines: materialLinesOf(cur.lines ?? []) });
        const commitReq = await prepareRequirementSync(tx, orgId, actor.id, so.projectId, { soOverrides: overrides });
        await stock.prepare();
        // Material already at site (untraced deliveries) counts towards the newly confirmed order; also activates the project.
        const commitDelivery = await prepareDeliveryRefresh(tx, orgId, actor.id, [so.projectId], stock.flows, { soOverrides: overrides });
        tx.update(soRef(orgId, id), { status: "APPROVED", approvedById: actor.id, approvedAt: now, statusNote: null, ...(action === "submit" ? { submittedById: actor.id, submittedAt: now } : {}), version: FieldValue.increment(1), updatedAt: now });
        log(tx, "Confirmed", ` (₹${dec.money(cur.total)}) — now locked; changes need a Super Admin-approved amendment`);
        stock.commit();
        if (stock.reservationsCreated.length) auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "stock.reserved", entityType: "sales_order", entityId: id, projectId: so.projectId, summary: `Reserved free warehouse stock automatically for ${cur.number}: ${stock.reservationsCreated.map((r) => `${r.quantity} ${stock.ibs.get(r.itemBrandId)?.label ?? "item"}`).join(", ")}` });
        commitReq();
        commitDelivery();
      });
      return;
    }
    case "close": {
      requireSuperAdmin(actor, "close a confirmed sales order");
      need(opts.note, "Give a reason for closing.");
      await adminDb().runTransaction(async (tx) => {
        const snap = await tx.get(soRef(orgId, id));
        const cur = { ...snap.data()!, id } as D;
        assertTransition(cur, LOCKED, opts.version, "sales order");
        const withdraw = await prepareWithdrawPending(tx, orgId, id, "Sales order closed");
        const resIds = await soReservations(tx, orgId, id);
        const commitReq = await prepareRequirementSync(tx, orgId, actor.id, so.projectId, { soOverrides: new Map([[id, { ...cur, status: "CLOSED" }]]) });
        const stock = new StockPosting(tx, orgId, actor.id, today);
        for (const r of resIds) stock.release(r, `Sales order ${cur.number} closed`, "system");
        await stock.prepare();
        tx.update(soRef(orgId, id), { status: "CLOSED", statusNote: opts.note ?? null, version: FieldValue.increment(1), updatedAt: nowTs() });
        withdraw();
        log(tx, "Closed");
        stock.commit();
        commitReq();
      });
      return;
    }
    case "cancel": {
      if ((LOCKED as readonly string[]).includes(so.status)) requireSuperAdmin(actor, "cancel a confirmed sales order");
      else requireAnyPermission(actor, ["so.manage", "so.approve"]);
      need(opts.note, "Give a reason for cancelling.");
      await adminDb().runTransaction(async (tx) => {
        const snap = await tx.get(soRef(orgId, id));
        const cur = { ...snap.data()!, id } as D;
        assertTransition(cur, ["DRAFT", "PENDING_APPROVAL", "REJECTED", "APPROVED"], opts.version, "sales order");
        if (((cur.lines ?? []) as DocumentData[]).some((l) => (l.deliveredQty ?? 0) > 0)) throw new ValidationError("Material has already been delivered against this order, so it cannot be cancelled. Close it instead.");
        const challans = await tx.get(col(orgId, COL.challans).where("soId", "==", id));
        if (challans.docs.some((c) => c.get("status") !== "CANCELLED")) throw new ValidationError("Delivery challans exist for this order. Cancel them first.");
        // A cancelled order leaves the contract, so its bills and client money must not stay live against it
        // (they would still count as billed / received, above the contract).
        const [raBills, receipts] = await Promise.all([tx.get(col(orgId, COL.raBills).where("soId", "==", id)), tx.get(col(orgId, COL.payments).where("soId", "==", id))]);
        const liveBills = raBills.docs.filter((b) => b.get("status") !== "CANCELLED");
        if (liveBills.length) throw new ValidationError(`Running bills exist for this order (${liveBills.map((b) => `RA-${b.get("raNumber")} ${b.get("number")}`).join(", ")}). Cancel them first.`);
        const liveReceipts = receipts.docs.filter((p) => p.get("direction") === "IN" && p.get("status") === "POSTED" && !p.get("refundOfId") && (p.get("amount") ?? 0) + (p.get("tdsAmount") ?? 0) > (p.get("refundedAmount") ?? 0));
        if (liveReceipts.length) throw new ValidationError(`Client receipts are recorded against this order (${liveReceipts.map((p) => p.get("number")).join(", ")}). Cancel them (and record them again against the right order) or refund them first.`);
        const withdraw = await prepareWithdrawPending(tx, orgId, id, "Sales order cancelled");
        const resIds = await soReservations(tx, orgId, id);
        const commitReq = await prepareRequirementSync(tx, orgId, actor.id, so.projectId, { soOverrides: new Map([[id, { ...cur, status: "CANCELLED" }]]) });
        const stock = new StockPosting(tx, orgId, actor.id, today);
        for (const r of resIds) stock.release(r, `Sales order ${cur.number} cancelled`, "system");
        await stock.prepare();
        tx.update(soRef(orgId, id), { status: "CANCELLED", statusNote: opts.note ?? null, version: FieldValue.increment(1), updatedAt: nowTs() });
        withdraw();
        log(tx, "Cancelled");
        stock.commit();
        commitReq();
      });
      return;
    }
  }
};

// ─────────────────────────── Amendment requests ───────────────────────────

type Snapshot = { header: Record<string, unknown>; lines: Record<string, unknown>[] };

/** sales-order.snapshotOf on a stored order. */
function snapshotOf(so: DocumentData): Snapshot {
  return {
    header: { revision: so.revision ?? 0, deliveryDate: so.deliveryDate ?? null, billingMethod: billingMethodOf(so), billTo: snapshotFrom(so.billTo), shipTo: snapshotFrom(so.shipTo), deliveryAddress: so.deliveryAddress ?? null, deliverySchedule: so.deliverySchedule ?? null, billingSchedule: so.billingSchedule ?? null, paymentTerms: so.paymentTerms ?? null, notes: so.notes ?? null, extraDiscount: extraDiscountOf(so.extraDiscount), total: dec.money(so.total) },
    lines: [...((so.lines ?? []) as DocumentData[])].sort((a, b) => a.lineNo - b.lineNo).map((l) => ({ id: l.id, lineNo: l.lineNo, clientPoLineId: l.clientPoLineId ?? null, itemBrandId: l.itemBrandId ?? null, kind: l.kind, description: l.description, hsnSac: l.hsnSac ?? null, unit: l.unit, quantity: dec.qty(l.quantity), rate: dec.rate(l.rate), discountPct: Number(dec.pct(l.discountPct)).toFixed(2), itemDiscountPct: Number(dec.pct(l.itemDiscountPct ?? l.discountPct)).toFixed(2), allowedItemBrandIds: allowedOf(l), gstRate: Number(dec.pct(l.gstRate)).toFixed(2), total: dec.money(l.total), deliveredQty: dec.qty(l.deliveredQty), invoicedQty: dec.qty(l.invoicedQty) })),
  };
}

const normalise = (lines: Record<string, unknown>[]) => lines.map((l) => [l.id ?? null, l.itemBrandId ?? null, l.clientPoLineId ?? null, l.description, l.unit, String(Number(l.quantity)), String(Number(l.rate)), String(Number(l.discountPct)), String(Number(l.itemDiscountPct ?? l.discountPct)), String(Number(l.gstRate)), JSON.stringify(l.allowedItemBrandIds ?? (l.itemBrandId ? [l.itemBrandId] : []))]);
const sameHeader = (a: Record<string, unknown>, b: Record<string, unknown>) => ["deliveryAddress", "deliverySchedule", "billingSchedule", "paymentTerms", "notes", "deliveryDate"].every((k) => (a[k] ?? null) === (b[k] ?? null)) && (a.billingMethod ?? "DELIVERY") === (b.billingMethod ?? "DELIVERY") && JSON.stringify(a.extraDiscount ?? null) === JSON.stringify(b.extraDiscount ?? null) && JSON.stringify(a.billTo ?? null) === JSON.stringify(b.billTo ?? null) && JSON.stringify(a.shipTo ?? null) === JSON.stringify(b.shipTo ?? null);

/**
 * Once running bills exist, an amendment may not switch the order between CGST + SGST and IGST (e.g. by billing a
 * branch in another state): bills already raised would no longer match the order. Cancel them first, or raise a
 * separate order for the other registration.
 */
async function assertTaxModeKept(tx: Transaction, orgId: string, so: D, nextMode: string, nextMethod?: string) {
  const methodChanged = !!nextMethod && nextMethod !== billingMethodOf(so);
  if ((so.taxMode ?? "INTRA") === nextMode && !methodChanged) return;
  const bills = await tx.get(col(orgId, COL.raBills).where("soId", "==", so.id));
  const live = bills.docs.filter((b) => b.get("status") !== "CANCELLED");
  if (!live.length) return;
  if (methodChanged) throw new ValidationError(`The billing method cannot change: ${live.length} running bill${live.length > 1 ? "s are" : " is"} already raised on this order under the current method. Cancel them first.`, { billingMethod: "Bills already raised." });
  const label = (m: string) => (m === "INTER" ? "IGST" : "CGST + SGST");
  throw new ValidationError(`This change moves the order from ${label(so.taxMode ?? "INTRA")} to ${label(nextMode)}, but ${live.length} running bill${live.length > 1 ? "s are" : " is"} already raised on it. Keep a billing address in the same state, or cancel those bills first.`, { billToAddressId: "Changes the GST type after billing." });
}

/** sales-order.validateAgainstHistory (stored lines). */
function validateAgainstHistory(before: DocumentData[], lines: BuiltLine[], itemOf: (old: DocumentData) => string | null) {
  for (const old of before) {
    const delivered = dec.qty(old.deliveredQty ?? 0);
    const next = lines.find((l) => l.id === old.id);
    if (!next) {
      if (cmpQty(delivered, "0") > 0) throw new ValidationError(`Line ${old.lineNo} has deliveries or invoices and cannot be removed.`);
      continue;
    }
    if (cmpQty(next.quantity, delivered) < 0) throw new ValidationError(`Line ${old.lineNo}: quantity cannot go below what was already delivered (${delivered}).`, { [`lines.${next.lineNo - 1}.quantity`]: `Minimum ${delivered}.` });
    if (itemOf(old) !== next.itemId && cmpQty(delivered, "0") > 0) throw new ValidationError(`Line ${old.lineNo}: the item of a delivered line cannot change.`);
  }
  for (const l of lines) if (l.id && !before.some((b) => b.id === l.id)) throw new ValidationError("A line does not belong to this sales order.");
}

const proposedInputOf = (so: D, header: Record<string, unknown>, lines: unknown[]): SoData =>
  parseInput(soSchema, { projectId: so.projectId, partyId: so.partyId, clientPoId: so.clientPoId ?? null, orderDate: so.orderDate, ...header, lines });

export const requestSoAmendment: Api["requestSoAmendment"] = async (actor, soId, input) => {
  requirePermission(actor, "so.manage", "You do not have permission to request sales-order changes.");
  const data = parseInput(soAmendmentSchema, input);
  const so = await loadScoped(actor, soId);
  if (!(LOCKED as readonly string[]).includes(so.status)) throw new ValidationError(so.status === "DRAFT" || so.status === "REJECTED" ? "This order is not approved yet — edit it directly." : "Amendments can only be requested on approved or in-fulfilment orders.");
  await assertProjectUsableFs(actor, so.projectId);
  const orgId = actor.organizationId;
  const reqId = newId();
  const admins = await superAdminIds(orgId, actor.id);
  const result = await adminDb().runTransaction(async (tx) => {
    const full = { ...(await tx.get(soRef(orgId, soId))).data()!, id: soId } as D;
    const proposedInput = proposedInputOf(full, { deliveryDate: data.deliveryDate, billingMethod: data.billingMethod, billToAddressId: data.billToAddressId, shipToAddressId: data.shipToAddressId, deliveryAddress: data.deliveryAddress, deliverySchedule: data.deliverySchedule, billingSchedule: data.billingSchedule, paymentTerms: data.paymentTerms, notes: data.notes, extraDiscount: data.extraDiscount ?? null }, data.lines);
    const { header, lines, itemOf } = await buildSoFs(tx, actor, proposedInput, soId, full);
    validateAgainstHistory(full.lines ?? [], lines, itemOf);
    await assertTaxModeKept(tx, orgId, full, header.taxMode, header.billingMethod);
    const before = snapshotOf(full);
    if (JSON.stringify(normalise(before.lines)) === JSON.stringify(normalise(lines as unknown as Record<string, unknown>[])) && sameHeader(before.header, header)) throw new ValidationError("Nothing has changed. Edit at least one line or detail.");
    const commitGuard = await claimUnique(tx, orgId, PENDING_GUARD, soId, reqId, () => new ConflictError("There is already a pending amendment request for this sales order. Withdraw it or wait for the decision."));
    const existing = await tx.get(col(orgId, COL.soAmendments).where("soId", "==", soId));
    const requestNo = existing.docs.reduce((m, d) => Math.max(m, d.get("requestNo") ?? 0), 0) + 1;
    commitGuard();
    const now = nowTs();
    const doc = {
      organizationId: orgId,
      soId,
      projectId: so.projectId,
      requestNo,
      reason: data.reason,
      proposed: JSON.parse(JSON.stringify({ header: { deliveryDate: data.deliveryDate, billingMethod: header.billingMethod, billToAddressId: header.billToAddressId ?? BILL_TO_REGISTERED, shipToAddressId: header.shipToAddressId ?? SHIP_TO_MANUAL, billTo: header.billTo, shipTo: header.shipTo, deliveryAddress: header.deliveryAddress, deliverySchedule: data.deliverySchedule, billingSchedule: data.billingSchedule, paymentTerms: header.paymentTerms, notes: data.notes, extraDiscount: header.extraDiscount, total: header.total }, lines: lines.map((l) => ({ ...l, id: l.id ?? null })) })),
      beforeSnapshot: JSON.parse(JSON.stringify(before)),
      status: "PENDING",
      requestedById: actor.id,
      requestedAt: now,
      decidedById: null,
      decidedAt: null,
      decisionNote: null,
      appliedRevision: null,
    };
    tx.create(ref(orgId, COL.soAmendments, reqId), doc);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so_amendment.requested", entityType: "so_amendment", entityId: reqId, projectId: so.projectId, summary: `Requested amendment #${requestNo} on ${so.number}: ${data.reason} (₹${dec.money(so.total)} → ₹${header.total})` });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so.amendment_requested", entityType: "sales_order", entityId: soId, projectId: so.projectId, summary: `Amendment #${requestNo} requested – ${data.reason}` });
    if (admins.length) notifyTx(tx, orgId, admins, { type: "so_amendment", title: `Amendment request on ${so.number}`, body: data.reason, link: `/sales-orders/${soId}#amendments` });
    return { ...doc, id: reqId, requestedAt: now.toDate() };
  });
  return result as unknown as Awaited<ReturnType<Api["requestSoAmendment"]>>;
};

export const withdrawSoAmendment: Api["withdrawSoAmendment"] = async (actor, requestId) => {
  const orgId = actor.organizationId;
  const snap = await ref(orgId, COL.soAmendments, requestId).get();
  if (!snap.exists) throw new NotFoundError("Amendment request");
  const req = snap.data()!;
  const so = await loadScoped(actor, req.soId).catch(() => null);
  if (!so) throw new NotFoundError("Amendment request");
  if (req.requestedById !== actor.id && actor.role !== "SUPER_ADMIN") throw new ForbiddenError("Only the person who raised this request can withdraw it.");
  await adminDb().runTransaction(async (tx) => {
    const fresh = await tx.get(ref(orgId, COL.soAmendments, requestId));
    if (fresh.get("status") !== "PENDING") throw new ConflictError("This request has already been decided.");
    tx.update(fresh.ref, { status: "WITHDRAWN", decidedAt: nowTs(), decidedById: actor.id });
    releaseUnique(tx, orgId, PENDING_GUARD, req.soId);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so_amendment.withdrawn", entityType: "so_amendment", entityId: requestId, projectId: req.projectId, summary: `Withdrew amendment #${req.requestNo} on ${so.number}` });
  });
};

/** Super Admin decision; approval re-validates and applies the change atomically (requirements, reservations, delivery). */
export const decideSoAmendment: Api["decideSoAmendment"] = async (actor, requestId, decision, note) => {
  if (actor.role !== "SUPER_ADMIN") throw new ForbiddenError("Only a Super Admin can approve or reject sales-order amendments.");
  const orgId = actor.organizationId;
  const first = await ref(orgId, COL.soAmendments, requestId).get();
  if (!first.exists) throw new NotFoundError("Amendment request");
  if (first.get("status") !== "PENDING") throw new ConflictError("This request has already been decided or withdrawn.");
  if (decision === "reject" && !note?.trim()) throw new ValidationError("Give a reason for rejecting.", { note: "Reason required." });
  const today = startOfToday();
  const result = await adminDb().runTransaction(async (tx) => {
    const reqSnap = await tx.get(ref(orgId, COL.soAmendments, requestId));
    const req = reqSnap.data()!;
    if (req.status !== "PENDING") throw new ConflictError("This request has already been decided.");
    const so = { ...(await tx.get(soRef(orgId, req.soId))).data()!, id: req.soId as string } as D;
    const now = nowTs();
    const decided = { status: decision === "approve" ? "APPROVED" : "REJECTED", decidedById: actor.id, decidedAt: now, decisionNote: note?.trim() || null };
    const notify = (title: string) => notifyTx(tx, orgId, [req.requestedById], { type: "so_amendment", title, body: note?.trim() || null, link: `/sales-orders/${so.id}#amendments` });
    if (decision === "reject") {
      tx.update(reqSnap.ref, decided);
      releaseUnique(tx, orgId, PENDING_GUARD, so.id);
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so_amendment.rejected", entityType: "so_amendment", entityId: requestId, projectId: so.projectId, summary: `Rejected amendment #${req.requestNo} on ${so.number} – ${note}` });
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so.amendment_rejected", entityType: "sales_order", entityId: so.id, projectId: so.projectId, summary: `Amendment #${req.requestNo} rejected – ${note}` });
      notify(`Amendment #${req.requestNo} on ${so.number} was rejected`);
      return { applied: false as const };
    }
    if (!(LOCKED as readonly string[]).includes(so.status)) throw new ValidationError("The sales order is no longer open for amendment.");
    const p = req.proposed as { header: Record<string, unknown>; lines: unknown[] };
    // Requests raised before the address book carry no choice: keep what the order had.
    const keepAddr = { billingMethod: (p.header.billingMethod as string | undefined) ?? billingMethodOf(so), billToAddressId: p.header.billToAddressId ?? str(so.billToAddressId) ?? BILL_TO_REGISTERED, shipToAddressId: p.header.shipToAddressId ?? str(so.shipToAddressId) ?? SHIP_TO_MANUAL };
    const data = proposedInputOf(so, { ...p.header, ...keepAddr, billTo: undefined, shipTo: undefined, total: undefined }, p.lines);
    const { header, lines, itemOf } = await buildSoFs(tx, actor, data, so.id, so);
    validateAgainstHistory(so.lines ?? [], lines, itemOf);
    await assertTaxModeKept(tx, orgId, so, header.taxMode, header.billingMethod);
    const lineDocs = applyLinesFs(so.lines ?? [], lines, itemOf);
    const revision = (so.revision ?? 0) + 1;
    let milestones = (so.milestones ?? []) as DocumentData[];
    if (milestones.length && milestones.every((m) => m.basis === "PERCENT")) milestones = soMilestoneDocs(header.total, milestones.map(toMilestoneInput)).map((m, i) => ({ ...m, id: milestones[i]!.id, achievedAt: milestones[i]!.achievedAt ?? null, achievedById: milestones[i]!.achievedById ?? null }));
    const changes = { ...headerDoc(header), revision, statusNote: `Revision ${revision} applied (amendment #${req.requestNo})`, lines: lineDocs, milestones, ...derived(lineDocs, milestones) };
    const after = { ...so, ...changes };
    const overrides = new Map([[so.id, after]]);
    const stock = new StockPosting(tx, orgId, actor.id, today);
    await queueAutoReservations(tx, stock, orgId, so.projectId, { soId: so.id, excludeSoId: so.id, extraLines: materialLinesOf(lineDocs) });
    const commitReq = await prepareRequirementSync(tx, orgId, actor.id, so.projectId, { soOverrides: overrides });
    await stock.prepare();
    const commitDelivery = await prepareDeliveryRefresh(tx, orgId, actor.id, [so.projectId], stock.flows, { soOverrides: overrides });
    const before = snapshotOf(so);
    const afterSnap = snapshotOf(after);
    tx.update(soRef(orgId, so.id), { ...changes, version: FieldValue.increment(1), updatedAt: now });
    tx.update(reqSnap.ref, { ...decided, appliedRevision: revision });
    releaseUnique(tx, orgId, PENDING_GUARD, so.id);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so_amendment.approved", entityType: "so_amendment", entityId: requestId, projectId: so.projectId, summary: `Approved amendment #${req.requestNo} on ${so.number} → revision ${revision}`, metadata: { before, after: afterSnap } });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "so.amended", entityType: "sales_order", entityId: so.id, projectId: so.projectId, summary: `Revision ${revision} applied (amendment #${req.requestNo}): ₹${before.header.total} → ₹${header.total}`, metadata: { before, after: afterSnap } });
    notify(`Amendment #${req.requestNo} on ${so.number} was approved (revision ${revision})`);
    stock.commit();
    commitReq();
    commitDelivery();
    return { applied: true as const, revision };
  });
  return result as Awaited<ReturnType<Api["decideSoAmendment"]>>;
};

// ─────────────────────────── Queries ───────────────────────────

function amendmentRow(d: D, user: (id: unknown) => { id: string; fullName: string } | null) {
  const requestedBy = user(d.requestedById) ?? { id: d.requestedById, fullName: "—" };
  const decidedBy = user(d.decidedById);
  return {
    id: d.id,
    organizationId: d.organizationId,
    soId: d.soId,
    projectId: d.projectId,
    requestNo: d.requestNo,
    reason: d.reason,
    proposed: d.proposed,
    beforeSnapshot: d.beforeSnapshot,
    status: d.status,
    requestedById: d.requestedById,
    requestedAt: toDateReq(d.requestedAt),
    decidedById: str(d.decidedById),
    decidedAt: toDate(d.decidedAt),
    decisionNote: str(d.decisionNote),
    appliedRevision: typeof d.appliedRevision === "number" ? d.appliedRevision : null,
    requestedBy,
    decidedBy: decidedBy ? { fullName: decidedBy.fullName } : null,
  };
}

export const getSalesOrder: Api["getSalesOrder"] = async (actor, id) => {
  requirePermission(actor, "so.view");
  const so = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const [parties, names, projectOf, user, amendSnap, cpo, challanSnap, poSnap] = await Promise.all([
    partiesById(orgId),
    itemBrandsById(orgId),
    projectRefs(orgId),
    userRefs(orgId),
    col(orgId, COL.soAmendments).where("soId", "==", id).get(),
    so.clientPoId ? readClientPo(null, orgId, so.clientPoId) : Promise.resolve(null),
    col(orgId, COL.challans).where("projectId", "==", so.projectId).get(),
    col(orgId, COL.purchaseOrders).where("projectId", "==", so.projectId).get(),
  ]);
  const lines = [...((so.lines ?? []) as DocumentData[])].sort((a, b) => a.lineNo - b.lineNo);
  const cpoLines = new Map(((cpo?.lines ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
  const ibIds = new Set(lines.map((l) => l.itemBrandId).filter(Boolean) as string[]);
  const challans = challanSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as D);
  const pos = poSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as D).filter((p) => !["CANCELLED", "DRAFT", "REJECTED"].includes(p.status));
  const uniq = <T extends { id: string }>(xs: T[]) => [...new Map(xs.map((x) => [x.id, x])).values()];
  const fulfilment = lines.map((l) => {
    const poLines = pos.flatMap((p) => ((p.lines ?? []) as DocumentData[]).filter((x) => l.itemBrandId && allowedOf(l).includes(x.itemBrandId)).map((x) => ({ x, po: { id: p.id, number: p.number as string, status: p.status as string } })));
    const traced = challans.filter((c) => c.status !== "CANCELLED" && ((c.lines ?? []) as DocumentData[]).some((x) => x.soLineId === l.id)).map((c) => ({ id: c.id, number: c.number as string, status: c.status as string }));
    return {
      lineId: l.id as string,
      requisitioned: "0",
      ordered: poLines.reduce((a, p) => addQty(a, dec.qty(p.x.quantity)), "0"),
      received: poLines.reduce((a, p) => addQty(a, dec.qty(p.x.acceptedQty)), "0"),
      delivered: l.kind === "MATERIAL" ? subQty(dec.qty(l.deliveredQty), dec.qty(l.returnedQty)) : dec.qty(l.invoicedQty),
      prs: [] as { id: string; number: string; status: string }[],
      pos: uniq(poLines.map((p) => p.po)),
      challans: uniq(traced),
      invoices: [] as { id: string; number: string; status: string }[],
    };
  });
  void ibIds;
  const requests = amendSnap.docs.map((d) => amendmentRow({ ...d.data(), id: d.id }, user)).sort((a, b) => b.requestNo - a.requestNo);
  const pending = requests.find((r) => r.status === "PENDING") ?? null;
  const locked = (LOCKED as readonly string[]).includes(so.status);
  const anyDelivered = lines.some((l) => (l.deliveredQty ?? 0) > 0);
  const project = projectOf(so.projectId);
  const row = soRow(so);
  return {
    so: {
      ...row,
      project: project ? { id: project.id, code: project.code, name: project.name, siteAddress: project.siteAddress } : null,
      party: partySelect(parties.get(so.partyId)),
      clientPo: cpo ? { id: cpo.id, number: cpo.number, clientPoNumber: cpo.clientPoNumber } : null,
      createdBy: user(so.createdById),
      submittedBy: user(so.submittedById),
      approvedBy: user(so.approvedById),
      challans: challans
        .filter((c) => c.soId === id)
        .sort((a, b) => toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime())
        .map((c) => ({ id: c.id, number: c.number, status: c.status, dispatchDate: toDate(c.dispatchDate) })),
      taxable: dec.money(so.taxable),
      taxAmount: dec.money(so.taxAmount),
      total: dec.money(so.total),
      lines: lines.map((l) => {
        const ib = l.itemBrandId ? names.get(l.itemBrandId) : undefined;
        const cl = l.clientPoLineId ? cpoLines.get(l.clientPoLineId) : undefined;
        return {
          id: l.id,
          soId: id,
          lineNo: l.lineNo,
          clientPoLineId: str(l.clientPoLineId),
          itemBrandId: str(l.itemBrandId),
          kind: l.kind,
          description: l.description,
          hsnSac: str(l.hsnSac),
          unit: l.unit,
          quantity: dec.qty(l.quantity),
          rate: dec.rate(l.rate),
          discountPct: Number(dec.pct(l.discountPct)).toFixed(2),
          /** The line's own discount; differs from discountPct only when the order has an extra discount. */
          itemDiscountPct: Number(dec.pct(l.itemDiscountPct ?? l.discountPct)).toFixed(2),
          gstRate: Number(dec.pct(l.gstRate)).toFixed(2),
          taxable: dec.money(l.taxable),
          taxAmount: dec.money(l.taxAmount),
          total: dec.money(l.total),
          deliveredQty: dec.qty(l.deliveredQty),
          returnedQty: dec.qty(l.returnedQty),
          invoicedQty: dec.qty(l.invoicedQty),
          itemBrand: ib ? { id: ib.id, item: { id: ib.item.id, code: ib.item.code, name: ib.item.name, unit: ib.item.unit }, brand: { name: ib.brand.name } } : null,
          clientPoLine: cl ? { lineNo: cl.lineNo, quantity: dec.qty(cl.quantity) } : null,
          installBasis: l.installBasis === "PERCENT" || l.installBasis === "PER_UNIT" || l.installBasis === "ORDER_PERCENT" ? (l.installBasis as "PERCENT" | "PER_UNIT" | "ORDER_PERCENT") : null,
          part: str(l.part),
          installValue: str(l.installValue),
          /** Brands allowed on the line (any may be bought and sent to site), with their names for "Make: A / B". */
          allowedItemBrandIds: allowedOf(l),
          allowedBrands: allowedOf(l).map((x) => names.get(x)?.brand.name ?? "").filter(Boolean),
        };
      }),
      amendmentRequests: requests,
    },
    fulfilment,
    pendingRequest: pending ? { id: pending.id, requestNo: pending.requestNo, reason: pending.reason, requestedBy: pending.requestedBy.fullName, requestedById: pending.requestedById, requestedAt: pending.requestedAt } : null,
    can: {
      edit: can(actor, "so.manage") && (EDITABLE as readonly string[]).includes(so.status),
      submit: can(actor, "so.manage") && (EDITABLE as readonly string[]).includes(so.status),
      approve: so.status === "PENDING_APPROVAL" && (can(actor, "so.manage") || can(actor, "so.approve")),
      approveBlockedReason: null as string | null,
      requestAmendment: can(actor, "so.manage") && locked && !pending,
      decideAmendment: isSuperAdmin(actor) && !!pending,
      withdrawAmendment: !!pending && (pending.requestedById === actor.id || isSuperAdmin(actor)),
      close: isSuperAdmin(actor) && locked,
      cancel: !anyDelivered && (locked ? isSuperAdmin(actor) && so.status === "APPROVED" : (can(actor, "so.manage") || can(actor, "so.approve")) && ["DRAFT", "PENDING_APPROVAL", "REJECTED"].includes(so.status)),
      deliver: can(actor, "grn.create") && ["APPROVED", "PARTIALLY_FULFILLED"].includes(so.status) && lines.some((l) => l.itemBrandId),
      planning: can(actor, "mrp.view"),
    },
  } as unknown as Awaited<ReturnType<Api["getSalesOrder"]>>;
};

/** All orders visible to the actor (org-wide read filtered by project scope). */
async function visibleOrders(actor: Actor, projectId?: string) {
  const q = projectId ? col(actor.organizationId, COL.salesOrders).where("projectId", "==", projectId) : col(actor.organizationId, COL.salesOrders);
  const [snap, visible] = await Promise.all([q.get(), requiredScopeFilter(actor)]);
  return snap.docs.map((d) => ({ ...d.data(), id: d.id }) as D).filter((s) => visible(s.projectId));
}

export const listSalesOrders: Api["listSalesOrders"] = async (actor, raw) => {
  requirePermission(actor, "so.view");
  const q = soListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const [base, parties, projectOf, cpos, pendingSnap] = await Promise.all([visibleOrders(actor, q.projectId), partiesById(orgId), projectRefs(orgId), col(orgId, COL.clientPos).get(), col(orgId, COL.soAmendments).where("status", "==", "PENDING").get()]);
  const cpoNumber = new Map(cpos.docs.map((d) => [d.id, d.get("number") as string]));
  const pendingBySo = new Set(pendingSnap.docs.map((d) => d.get("soId") as string));
  const needle = q.q?.toLocaleLowerCase("en-IN");
  const rows = base
    .filter((s) => !q.status || s.status === q.status)
    .filter((s) => !q.partyId || s.partyId === q.partyId)
    .filter((s) => !needle || [s.number, parties.get(s.partyId)?.name, ...((s.lines ?? []) as DocumentData[]).map((l) => l.description)].some((x) => String(x ?? "").toLocaleLowerCase("en-IN").includes(needle)))
    .sort(by<D>((s) => s.orderDate, "desc", (s) => String(toDateReq(s.createdAt).getTime()).padStart(15, "0")));
  // Ties on order date: newest first (createdAt desc).
  rows.sort((a, b) => (a.orderDate === b.orderDate ? toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime() : 0));
  const byStatus: Record<string, { count: number; total: string }> = {};
  for (const s of base) {
    const cur = byStatus[s.status] ?? { count: 0, total: "0.00" };
    byStatus[s.status] = { count: cur.count + 1, total: dec.money(enc.money(cur.total) + (s.total ?? 0)) };
  }
  return {
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    pendingAmendments: base.filter((s) => pendingBySo.has(s.id)).length,
    rows: paginate(rows, q.page, q.pageSize).map((r) => {
      const mat = ((r.lines ?? []) as DocumentData[]).filter((l) => l.kind === "MATERIAL" && l.itemBrandId && (l.quantity ?? 0) > 0);
      const share = mat.reduce((a, l) => a + Math.min(Math.max((l.deliveredQty ?? 0) - (l.returnedQty ?? 0), 0), l.quantity) / l.quantity, 0);
      const p = projectOf(r.projectId);
      return { id: r.id, number: r.number, revision: r.revision ?? 0, status: r.status, orderDate: toDateReq(r.orderDate).toISOString(), deliveryDate: toDate(r.deliveryDate)?.toISOString() ?? null, total: dec.money(r.total), party: { id: r.partyId, name: parties.get(r.partyId)?.name ?? r.partyName ?? "—" }, project: p ? { id: p.id, code: p.code } : { id: r.projectId, code: r.projectCode ?? "" }, clientPo: r.clientPoId ? (cpoNumber.get(r.clientPoId) ?? null) : null, fulfilledPct: mat.length > 0 ? Math.min(100, Math.round((share / mat.length) * 100)) : 0, pendingAmendment: pendingBySo.has(r.id) };
    }),
    byStatus,
  } as Awaited<ReturnType<Api["listSalesOrders"]>>;
};

export const salesOrderPrefill: Api["salesOrderPrefill"] = async (actor, opts) => {
  requirePermission(actor, "so.manage");
  const orgId = actor.organizationId;
  let projectId = opts.projectId ?? null;
  let partyId: string | null = null;
  let clientPoId: string | null = null;
  let lines: { clientPoLineId: string; description: string; allowedItemBrandIds: string[]; hsnSac: string | null; unit: string; quantity: string; rate: string; discountPct: string; gstRate: string; note: string }[] = [];
  if (opts.clientPoId) {
    const cpo = await readClientPo(null, orgId, opts.clientPoId);
    const visible = await requiredScopeFilter(actor);
    if (!cpo || !visible(cpo.projectId)) throw new NotFoundError("Client PO");
    if (cpo.status !== "ACTIVE") throw new ValidationError("Only an approved (active) client PO can be ordered against.");
    projectId = cpo.projectId;
    partyId = cpo.partyId;
    clientPoId = cpo.id;
    const used = await soQtyByLineFs(null, orgId, cpo.id);
    lines = [...((cpo.lines ?? []) as DocumentData[])]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((l) => ({ l, left: subQty(dec.qty(l.quantity), used.get(l.id) ?? "0") }))
      .filter(({ left }) => cmpQty(left, "0") > 0)
      .map(({ l, left }) => ({ clientPoLineId: l.id, description: l.description, allowedItemBrandIds: (l.allowedItemBrandIds ?? []) as string[], hsnSac: l.hsnSac ?? null, unit: l.unit, quantity: left, rate: dec.rate(l.rate), discountPct: String(Number(dec.pct(l.discountPct))), gstRate: String(Number(dec.pct(l.gstRate))), note: `Contract line ${l.lineNo}${l.boqRef ? ` (${l.boqRef})` : ""}: ${dec.qty(l.quantity)} ${l.unit}, ${used.get(l.id) ?? "0"} already on orders` }));
  } else if (projectId) {
    await assertProjectVisibleFs(actor, projectId);
    // The project's own client comes first; else the client of its latest active client PO, else of its latest order.
    const own = (await ref(orgId, COL.projects, projectId).get()).get("clientId");
    const cpos = (await col(orgId, COL.clientPos).where("projectId", "==", projectId).get()).docs.filter((d) => d.get("status") === "ACTIVE").sort((a, b) => String(b.get("poDate")).localeCompare(String(a.get("poDate"))));
    if (typeof own === "string" && own) partyId = own;
    else if (cpos[0]) partyId = cpos[0].get("partyId");
    else {
      const sos = (await col(orgId, COL.salesOrders).where("projectId", "==", projectId).get()).docs.filter((d) => d.get("status") !== "CANCELLED").sort((a, b) => toDateReq(b.get("createdAt")).getTime() - toDateReq(a.get("createdAt")).getTime());
      partyId = sos[0]?.get("partyId") ?? null;
    }
  }
  const project = projectId ? (await projectRefs(orgId))(projectId) : null;
  return { projectId, partyId, clientPoId, deliveryAddress: project?.siteAddress ?? "", lines };
};

export const salesOrderOptions: Api["salesOrderOptions"] = async (actor, opts = {}) => {
  if (!can(actor, "so.view")) return [];
  const statuses: readonly string[] = opts.deliverable ? ["APPROVED", "PARTIALLY_FULFILLED"] : LOCKED;
  const [rows, parties, projectOf] = await Promise.all([visibleOrders(actor, opts.projectId), partiesById(actor.organizationId), projectRefs(actor.organizationId)]);
  return rows
    .filter((r) => statuses.includes(r.status))
    .sort((a, b) => String(b.orderDate).localeCompare(String(a.orderDate)))
    .slice(0, 500)
    .map((r) => ({ id: r.id, label: r.number, hint: `${projectOf(r.projectId)?.code ?? r.projectCode ?? ""} · ${parties.get(r.partyId)?.name ?? r.partyName ?? ""}`, projectId: r.projectId, partyId: r.partyId }));
};

export const salesOrderAccess: Api["salesOrderAccess"] = async (actor, id) => {
  if (!can(actor, "so.view")) return null;
  const r = await loadScoped(actor, id).catch(() => null);
  if (!r) return null;
  return { projectId: r.projectId, label: r.number, canView: true, canUpload: can(actor, "so.manage") || can(actor, "so.approve"), locked: !["DRAFT", "REJECTED"].includes(r.status) };
};

export const soAmendmentAccess: Api["soAmendmentAccess"] = async (actor, id) => {
  if (!can(actor, "so.view")) return null;
  const snap = await ref(actor.organizationId, COL.soAmendments, id).get();
  if (!snap.exists) return null;
  const so = await loadScoped(actor, snap.get("soId")).catch(() => null);
  if (!so) return null;
  return { projectId: snap.get("projectId"), label: `${so.number} amendment #${snap.get("requestNo")}`, canView: true, canUpload: can(actor, "so.manage"), locked: snap.get("status") !== "PENDING" };
};

export const listPendingSoAmendments: Api["listPendingSoAmendments"] = async (actor) => {
  if (!can(actor, "so.view")) return [];
  const orgId = actor.organizationId;
  const [snap, visible, user, projectOf] = await Promise.all([col(orgId, COL.soAmendments).where("status", "==", "PENDING").get(), requiredScopeFilter(actor), userRefs(orgId), projectRefs(orgId)]);
  const rows = snap.docs.map((d) => ({ ...d.data(), id: d.id }) as D).filter((r) => visible(r.projectId));
  const sos = rows.length ? await adminDb().getAll(...rows.map((r) => soRef(orgId, r.soId))) : [];
  return rows
    .map((r, i) => {
      const so = sos[i]!;
      return { ...amendmentRow(r, user), so: { id: so.id, number: so.get("number"), total: decM(so.get("total")) }, project: { code: projectOf(r.projectId)?.code ?? "" }, requestedBy: { fullName: user(r.requestedById)?.fullName ?? "—" } };
    })
    .sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime()) as unknown as Awaited<ReturnType<Api["listPendingSoAmendments"]>>;
};

/** Current version (the "Save & confirm" action re-reads it after saving). */
export const salesOrderVersion: Api["salesOrderVersion"] = async (actor, id) => (await loadScoped(actor, id)).version ?? 1;

/** Quotation this order was converted from (SO page link). */
export const sourceQuotationOfSo: Api["sourceQuotationOfSo"] = async (actor, soId) => {
  const snap = await col(actor.organizationId, COL.clientQuotations).where("convertedSoId", "==", soId).limit(1).get();
  const d = snap.docs[0];
  return d ? { id: d.id, number: d.get("number") as string, status: d.get("status") as string } : null;
};

export { decP, decQ, decR, dayOf, CONFIRMED_SO };
