import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { ForbiddenError, NotFoundError, ValidationError, ConflictError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { usersById } from "@/lib/firebase/masters";
import { enc } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, col, has, loadAll, newId, nowTs, ref, toDateReq, uniqueRef } from "@/lib/firebase/store";
import { addMoney, addQty, cmpMoney, cmpQty, minQty, pctOf, subMoney, subQty, taxModeFor, type TaxMode } from "@/lib/money";
import { can } from "@/lib/permissions/definitions";
import { isSuperAdmin, parseInput, requireAnyPermission, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import { assertProjectUsableFs, assertTransition, getCommercialSettingsFs, itemBrandsById, partiesById, projectRefs, scopeFilter } from "@/modules/commercial/core.fs";
import { priceDocument } from "@/modules/commercial/pricing";
import type { EntityAccess } from "@/modules/documents/access";
import { startOfToday } from "@/modules/tasks/rules";
import { billOutstanding, day, isBillOpen, iso, m2, p2, q3, r4, withId, type D } from "./fs-shared";
import type { Api } from "./bills.types";
import { billListQuerySchema, billSchema, exceptionsOf } from "./bills.shared";
import { billableQty, invoiceKeyOf, matchBill, type GrnLineRef, type MatchException, type MatchMode, type PoLineRef } from "./match";

/**
 * Supplier bills on Firestore (`supplierBills`, lines embedded). Same rules as the original service:
 *  - one project per bill (or none for a general-stock / warehouse / office PO: never charged to a project);
 *  - 2-way / 3-way match against the PO + posted receipts, re-checked inside the approval transaction;
 *  - ONLY approval moves the PO-line / receipt-line `billedQty` counters; a bill never moves stock;
 *  - duplicate supplier invoice number per supplier prevented by a guard doc `uniques/supplier_invoice_…`
 *    that lives while the bill is not cancelled.
 */

const OPEN_PO = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"];
const stateOfGstin = (g: string | null) => (g ? g.slice(0, 2) : null);
const guardRef = (orgId: string, partyId: string, invoiceKey: string) => uniqueRef(orgId, "supplier_invoice", partyId, invoiceKey);
const dateOf = (s: string) => new Date(`${s}T00:00:00.000Z`);

type Refs = { po: D; poLines: PoLineRef[]; grnLines: GrnLineRef[]; grns: D[] };

/** PO + posted-receipt counters used for matching. With `tx` the documents are read (and locked) in the transaction. */
async function matchRefs(orgId: string, poId: string, tx?: Transaction): Promise<Refs> {
  const poSnap = tx ? await tx.get(ref(orgId, COL.purchaseOrders, poId)) : await ref(orgId, COL.purchaseOrders, poId).get();
  if (!poSnap.exists) throw new NotFoundError("Purchase order");
  const grnQ = col(orgId, COL.grns).where("poId", "==", poId).where("status", "==", "POSTED");
  const grnSnap = tx ? await tx.get(grnQ) : await grnQ.get();
  const po = withId(poSnap);
  const grns = grnSnap.docs.map(withId);
  const poLines: PoLineRef[] = ((po.lines ?? []) as DocumentData[]).map((l) => ({ id: l.id, rate: r4(l.rate), quantity: q3(l.quantity), acceptedQty: q3(l.acceptedQty), billedQty: q3(l.billedQty), unit: l.unit ?? null }));
  const grnLines: GrnLineRef[] = grns.flatMap((g) => ((g.lines ?? []) as DocumentData[]).filter((l) => l.poLineId).map((l) => ({ id: l.id as string, poLineId: (l.poLineId ?? null) as string | null, acceptedQty: q3(l.acceptedQty), billedQty: q3(l.billedQty), grnNumber: g.number as string })));
  return { po, poLines, grnLines, grns };
}

async function buildBill(actor: Parameters<typeof scopeFilter>[0], data: ReturnType<typeof billSchema.parse>, tx?: Transaction) {
  const orgId = actor.organizationId;
  const settings = await getCommercialSettingsFs(orgId);
  const visible = await scopeFilter(actor);
  let projectId = data.projectId;
  let partyId = data.partyId;
  let refs: Refs | null = null;
  let generalStock = false;
  if (data.poId) {
    refs = await matchRefs(orgId, data.poId, tx);
    const po = refs.po;
    if (!visible(po.projectId)) throw new ValidationError("Choose a purchase order you can see.", { poId: "Purchase order not found." });
    if (!OPEN_PO.includes(po.status)) throw new ValidationError(`${po.number} is not approved yet, so it cannot be billed.`, { poId: "PO not approved." });
    if (partyId && partyId !== po.partyId) throw new ValidationError("The supplier must be the one on the purchase order.", { partyId: "Different from the PO supplier." });
    partyId = po.partyId;
    if (projectId && po.projectId && projectId !== po.projectId) throw new ValidationError(`${po.number} belongs to a different project.`, { poId: "PO of another project." });
    if (!po.projectId && projectId) throw new ValidationError(`${po.number} is a general-stock / combined order, so its bill is not charged to a project.`, { projectId: "General-stock PO." });
    generalStock = !po.projectId;
    projectId = po.projectId ?? projectId;
  }
  if (!projectId && !generalStock) throw new ValidationError("Select the project this bill is for.", { projectId: "Select the project this is for." });
  if (!partyId) throw new ValidationError("Select the supplier.", { partyId: "Select the supplier." });
  if (projectId) await assertProjectUsableFs(actor as never, projectId);
  const party = (await partiesById(orgId)).get(partyId);
  if (!party || !party.isSupplier) throw new ValidationError("Choose a supplier.", { partyId: "Not a supplier." });
  if (party.status !== "ACTIVE") throw new ValidationError("This supplier is inactive.", { partyId: "Inactive supplier." });
  const mode: TaxMode = taxModeFor(settings.stateCode, stateOfGstin(data.supplierGstin) ?? party.stateCode);
  const poLineMap = new Map(((refs?.po.lines ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
  const grnMap = new Map((refs?.grnLines ?? []).map((g) => [g.id, g]));
  data.lines.forEach((l, i) => {
    if (l.poLineId && !poLineMap.has(l.poLineId)) throw new ValidationError(`Line ${i + 1} does not belong to the selected purchase order.`, { [`lines.${i}.poLineId`]: "Not on this PO." });
    if (l.grnLineId) {
      const g = grnMap.get(l.grnLineId);
      if (!g || g.poLineId !== l.poLineId) throw new ValidationError(`Line ${i + 1}: the site receipt line does not match this PO line.`, { [`lines.${i}.grnLineId`]: "Wrong receipt line." });
    }
  });
  const ibs = await itemBrandsById(orgId);
  const ibIds = [...new Set(data.lines.map((l) => l.itemBrandId ?? (l.poLineId ? (poLineMap.get(l.poLineId)!.itemBrandId as string) : null)).filter(Boolean) as string[])];
  if (ibIds.some((id) => !ibs.has(id))) throw new ValidationError("An item on the bill was not found.");
  const priced = priceDocument(data.lines, mode, { charges: data.charges, chargesGstRate: data.chargesGstRate, roundToRupee: data.roundToRupee });
  const tdsAmount = data.tdsSection && Number(data.tdsRate) > 0 ? pctOf(priced.totals.taxable, data.tdsRate) : "0.00";
  const netPayable = subMoney(priced.totals.total, tdsAmount);
  if (cmpMoney(netPayable, "0") < 0) throw new ValidationError("TDS cannot exceed the bill total.", { tdsRate: "Too high." });
  const lines = priced.lines.map((l, i) => {
    const pl = l.poLineId ? poLineMap.get(l.poLineId) : undefined;
    return {
      id: newId(), lineNo: i + 1, poLineId: l.poLineId, grnLineId: l.grnLineId, itemBrandId: l.itemBrandId ?? (pl?.itemBrandId as string | undefined) ?? null, description: l.description, hsnCode: l.hsnCode ?? (pl?.hsnCode as string | undefined) ?? null, unit: l.unit ?? (pl?.unit as string | undefined) ?? null,
      quantity: enc.qty(l.quantity), rate: enc.rate(l.rate), discountPct: enc.pct(l.discountPct), gstRate: enc.pct(l.gstRate), taxable: enc.money(l.amounts.taxable), taxAmount: enc.money(l.amounts.tax), total: enc.money(l.amounts.total),
    };
  });
  const match = matchBill({
    mode: settings.billMatchMode, rateTolerancePct: settings.rateTolerancePct, billTaxMode: mode, poTaxMode: (refs?.po.taxMode as TaxMode | undefined) ?? null, supplierGstin: data.supplierGstin, partyGstin: party.gstin, hasPo: !!refs,
    lines: lines.map((l) => ({ lineNo: l.lineNo, description: l.description, quantity: q3(l.quantity), rate: r4(l.rate), poLineId: l.poLineId, grnLineId: l.grnLineId })),
    poLines: refs?.poLines ?? [], grnLines: refs?.grnLines ?? [],
  });
  let dueDate = data.dueDate;
  if (!dueDate && party.paymentTermsDays !== null) {
    const d = dateOf(data.invoiceDate);
    d.setUTCDate(d.getUTCDate() + party.paymentTermsDays);
    dueDate = d.toISOString().slice(0, 10);
  }
  const header = {
    partyId: party.id, projectId: projectId ?? null, poId: refs?.po.id ?? null, supplierInvoiceNo: data.supplierInvoiceNo, invoiceKey: invoiceKeyOf(data.supplierInvoiceNo), invoiceDate: data.invoiceDate, dueDate: dueDate ?? null,
    supplierGstin: data.supplierGstin ?? party.gstin ?? null, taxMode: mode, taxable: enc.money(priced.totals.taxable), cgst: enc.money(priced.totals.cgst), sgst: enc.money(priced.totals.sgst), igst: enc.money(priced.totals.igst), charges: enc.money(priced.totals.charges), chargesGstRate: enc.pct(data.chargesGstRate), roundOff: enc.money(priced.totals.roundOff), total: enc.money(priced.totals.total),
    tdsSection: data.tdsSection, tdsRate: data.tdsSection ? enc.pct(data.tdsRate) : null, tdsAmount: enc.money(tdsAmount), netPayable: enc.money(netPayable), matchStatus: match.status, exceptions: { list: match.exceptions }, remarks: data.remarks ?? null,
  };
  if (!header.invoiceKey) throw new ValidationError("Enter the supplier's invoice number.", { supplierInvoiceNo: "Required." });
  return { header, lines, party, total: priced.totals.total };
}

/** READ: the duplicate guard; returns the WRITE function. Throws when another live bill owns the invoice number. */
async function claimInvoice(tx: Transaction, orgId: string, partyId: string, invoiceKey: string, billId: string): Promise<() => void> {
  const r = guardRef(orgId, partyId, invoiceKey);
  const s = await tx.get(r);
  if (s.exists && s.get("ownerId") !== billId) {
    const owner = await tx.get(ref(orgId, COL.supplierBills, s.get("ownerId")));
    if (owner.exists && owner.get("status") !== "CANCELLED") throw new ValidationError(`This supplier invoice is already entered as ${owner.get("number")} (invoice ${owner.get("supplierInvoiceNo")}). Duplicate bills are not allowed.`, { supplierInvoiceNo: `Already entered as ${owner.get("number")}.` });
  }
  return () => tx.set(r, { kind: "supplier_invoice", ownerId: billId, createdAt: nowTs() });
}

export const createBill: Api["createBill"] = async (actor, input) => {
  requirePermission(actor, "bills.manage");
  const data = parseInput(billSchema, input);
  const orgId = actor.organizationId;
  const id = newId();
  const out = await adminDb().runTransaction(async (tx) => {
    const { header, lines, party, total } = await buildBill(actor, data, tx);
    const claim = await claimInvoice(tx, orgId, header.partyId, header.invoiceKey, id);
    const number = await allocateDocNumber(tx, orgId, "SB", startOfToday());
    const doc = { organizationId: orgId, number, ...header, paidAmount: 0, adjustedAmount: 0, status: "DRAFT", overrideReason: null, statusNote: null, version: 1, createdById: actor.id, submittedById: null, submittedAt: null, approvedById: null, approvedAt: null, createdAt: nowTs(), updatedAt: nowTs(), lines };
    tx.create(ref(orgId, COL.supplierBills, id), doc);
    claim();
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "bill.created", entityType: "supplier_bill", entityId: id, projectId: header.projectId, summary: `Entered supplier bill ${number} – ${party.name} invoice ${data.supplierInvoiceNo} – ₹${total}${header.matchStatus === "EXCEPTION" ? " (match exceptions)" : ""}` });
    return { id, number, projectId: header.projectId };
  });
  return out as unknown as Awaited<ReturnType<Api["createBill"]>>;
};

async function loadScoped(actor: Parameters<typeof scopeFilter>[0], id: string, tx?: Transaction): Promise<D> {
  const s = tx ? await tx.get(ref(actor.organizationId, COL.supplierBills, id)) : await ref(actor.organizationId, COL.supplierBills, id).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) throw new NotFoundError("Supplier bill");
  return withId(s);
}

export const updateBill: Api["updateBill"] = async (actor, id, version, input) => {
  requirePermission(actor, "bills.manage");
  const data = parseInput(billSchema, input);
  const orgId = actor.organizationId;
  const before = await loadScoped(actor, id);
  if (!["DRAFT", "REJECTED"].includes(before.status)) throw new ValidationError("Only draft or rejected bills can be edited.");
  await adminDb().runTransaction(async (tx) => {
    const cur = await tx.get(ref(orgId, COL.supplierBills, id));
    assertTransition(cur.data(), ["DRAFT", "REJECTED"], version, "supplier bill");
    const { header, lines, total } = await buildBill(actor, data, tx);
    const claim = await claimInvoice(tx, orgId, header.partyId, header.invoiceKey, id);
    tx.update(cur.ref, { ...header, lines, status: "DRAFT", statusNote: null, overrideReason: null, version: FieldValue.increment(1), updatedAt: nowTs() });
    // The old invoice number is released when it changed (guard of an old key / party).
    if (cur.get("invoiceKey") !== header.invoiceKey || cur.get("partyId") !== header.partyId) tx.delete(guardRef(orgId, cur.get("partyId"), cur.get("invoiceKey")));
    claim();
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "bill.updated", entityType: "supplier_bill", entityId: id, projectId: header.projectId, summary: `Edited supplier bill ${before.number} – ₹${total}` });
  });
};

// ─────────────────────────── Actions ───────────────────────────

function rematch(bill: D, refs: Refs | null, settings: Awaited<ReturnType<typeof getCommercialSettingsFs>>, partyGstin: string | null) {
  const lines = ((bill.lines ?? []) as DocumentData[]).map((l) => ({ lineNo: l.lineNo as number, description: l.description as string, quantity: q3(l.quantity), rate: r4(l.rate), poLineId: (l.poLineId ?? null) as string | null, grnLineId: (l.grnLineId ?? null) as string | null }));
  return matchBill({ mode: settings.billMatchMode as MatchMode, rateTolerancePct: settings.rateTolerancePct, billTaxMode: bill.taxMode, poTaxMode: (refs?.po.taxMode as TaxMode | undefined) ?? null, supplierGstin: bill.supplierGstin ?? null, partyGstin, hasPo: !!refs, lines: refs ? lines : [], poLines: refs?.poLines ?? [], grnLines: refs?.grnLines ?? [] });
}

/** WRITE: adds (+1) / removes (-1) this bill's quantities on the PO lines and receipt lines (documents were read in the transaction). */
function applyBilled(tx: Transaction, orgId: string, bill: D, refs: Refs, sign: 1 | -1): Record<string, string> {
  const ex = exceptionsOf(bill.exceptions ?? null);
  const grnApplied: Record<string, string> = {};
  const poLines = ((refs.po.lines ?? []) as DocumentData[]).map((l) => ({ ...l }));
  const grns = refs.grns.map((g) => ({ ...g, lines: ((g.lines ?? []) as DocumentData[]).map((l) => ({ ...l })) }));
  let poTouched = false;
  const grnTouched = new Set<string>();
  for (const l of (bill.lines ?? []) as DocumentData[]) {
    const q = q3(l.quantity);
    if (l.poLineId) {
      const pl = poLines.find((x) => x.id === l.poLineId);
      if (pl) {
        const cur = q3(pl.billedQty);
        const next = sign === 1 ? addQty(cur, q) : subQty(cur, q);
        pl.billedQty = enc.qty(cmpQty(next, "0") < 0 ? "0" : next);
        poTouched = true;
      }
    }
    if (l.grnLineId) {
      for (const g of grns) {
        const gl = g.lines.find((x) => x.id === l.grnLineId);
        if (!gl) continue;
        if (sign === 1) {
          const room = subQty(q3(gl.acceptedQty), q3(gl.billedQty));
          const add = cmpQty(room, "0") > 0 ? minQty(q, room) : "0";
          grnApplied[l.grnLineId] = addQty(grnApplied[l.grnLineId] ?? "0", add);
          gl.billedQty = enc.qty(addQty(q3(gl.billedQty), add));
        } else {
          const take = ex.grnApplied?.[l.grnLineId] ?? q;
          const next = subQty(q3(gl.billedQty), take);
          gl.billedQty = enc.qty(cmpQty(next, "0") < 0 ? "0" : next);
        }
        grnTouched.add(g.id);
      }
    }
  }
  if (poTouched) tx.update(ref(orgId, COL.purchaseOrders, refs.po.id), { lines: poLines, updatedAt: nowTs() });
  for (const g of grns) if (grnTouched.has(g.id)) tx.update(ref(orgId, COL.grns, g.id), { lines: g.lines, updatedAt: nowTs() });
  return grnApplied;
}

export const billAction: Api["billAction"] = async (actor, id, action, opts) => {
  const orgId = actor.organizationId;
  const bill0 = await loadScoped(actor, id);
  const log = (tx: Transaction, verb: string, extra = "") => auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `bill.${action}`, entityType: "supplier_bill", entityId: id, projectId: bill0.projectId ?? null, summary: `${verb} supplier bill ${bill0.number}${extra}${opts.note ? ` – ${opts.note}` : ""}` });
  const need = (cond: unknown, msg: string) => {
    if (!cond) throw new ValidationError(msg, { note: msg });
  };
  const bRef = ref(orgId, COL.supplierBills, id);
  const partyGstin = async () => (await loadAll(orgId, COL.parties)).get(bill0.partyId)?.gstin ?? null;
  const settings = await getCommercialSettingsFs(orgId);
  switch (action) {
    case "submit": {
      requireAnyPermission(actor, ["bills.manage", "bills.approve"]);
      const override = !!opts.override && can(actor, "bills.override_match");
      if (opts.override && !override) throw new ForbiddenError("You do not have permission to override match exceptions.");
      if (override) need(opts.note?.trim(), "Give the reason for accepting the bill despite the exceptions.");
      const gstin = await partyGstin();
      return adminDb().runTransaction(async (tx) => {
        const cur = await tx.get(bRef);
        assertTransition(cur.data(), ["DRAFT", "REJECTED"], opts.version, "supplier bill");
        const fresh = withId(cur);
        const refs = fresh.poId ? await matchRefs(orgId, fresh.poId, tx) : null;
        const m = rematch(fresh, refs, settings, gstin);
        if (m.exceptions.length && !override) {
          tx.update(bRef, { status: "PENDING_APPROVAL", submittedById: actor.id, submittedAt: nowTs(), statusNote: null, matchStatus: m.status, exceptions: { list: m.exceptions }, version: FieldValue.increment(1), updatedAt: nowTs() });
          log(tx, "Submitted", ` (₹${m2(fresh.total)}) — ${m.exceptions.length} match exception(s) need an override`);
          return { approved: false, exceptions: m.exceptions.map((e) => e.message) };
        }
        const grnApplied = refs ? applyBilled(tx, orgId, fresh, refs, 1) : {};
        tx.update(bRef, { status: "APPROVED", submittedById: actor.id, submittedAt: nowTs(), approvedById: actor.id, approvedAt: nowTs(), matchStatus: m.status, exceptions: { list: m.exceptions, grnApplied }, overrideReason: override && m.exceptions.length ? (opts.note ?? null) : null, statusNote: null, version: FieldValue.increment(1), updatedAt: nowTs() });
        log(tx, override && m.exceptions.length ? "Finalized with override" : "Finalized", ` (₹${m2(fresh.total)})`);
        return { approved: true, exceptions: [] as string[] };
      }) as never;
    }
    case "reject":
      requireAnyPermission(actor, ["bills.manage", "bills.approve"]);
      need(opts.note, "Give a reason for rejecting.");
      return adminDb().runTransaction(async (tx) => {
        const cur = await tx.get(bRef);
        assertTransition(cur.data(), ["PENDING_APPROVAL"], opts.version, "supplier bill");
        tx.update(bRef, { status: "REJECTED", statusNote: opts.note ?? null, version: FieldValue.increment(1), updatedAt: nowTs() });
        log(tx, "Rejected");
      }) as never;
    case "approve": {
      requireAnyPermission(actor, ["bills.manage", "bills.approve"]);
      if (opts.override) {
        requirePermission(actor, "bills.override_match", "You do not have permission to override match exceptions.");
        need(opts.note?.trim(), "Give the reason for approving despite the exceptions.");
      }
      const gstin = await partyGstin();
      return adminDb().runTransaction(async (tx) => {
        const cur = await tx.get(bRef);
        const fresh = withId(cur);
        if (fresh.status !== "PENDING_APPROVAL" || fresh.version !== opts.version) throw new ValidationError("This bill was changed by someone else or is no longer pending approval. Reload and try again.");
        const refs = fresh.poId ? await matchRefs(orgId, fresh.poId, tx) : null;
        const m = rematch(fresh, refs, settings, gstin);
        if (m.exceptions.length && !opts.override) throw new ValidationError(`This bill does not match the purchase order / receipts: ${m.exceptions.map((e) => e.message).join(" ")} Reject it, or approve with an override and a reason.`);
        const grnApplied = refs ? applyBilled(tx, orgId, fresh, refs, 1) : {};
        tx.update(bRef, { status: "APPROVED", approvedById: actor.id, approvedAt: nowTs(), matchStatus: m.status, exceptions: { list: m.exceptions, grnApplied }, overrideReason: opts.override && m.exceptions.length ? (opts.note ?? null) : null, version: FieldValue.increment(1), updatedAt: nowTs() });
        log(tx, opts.override && m.exceptions.length ? "Approved with override" : "Approved", ` (₹${m2(fresh.total)})`);
      }) as never;
    }
    case "cancel": {
      if (bill0.status === "APPROVED") requireSuperAdmin(actor, "cancel a finalized supplier bill");
      else requireAnyPermission(actor, ["bills.manage", "bills.approve"]);
      need(opts.note, "Give a reason for cancelling.");
      return adminDb().runTransaction(async (tx) => {
        const cur = await tx.get(bRef);
        assertTransition(cur.data(), ["DRAFT", "PENDING_APPROVAL", "REJECTED", "APPROVED"], opts.version, "supplier bill");
        const fresh = withId(cur);
        if (cmpMoney(m2(fresh.paidAmount), "0") > 0) throw new ValidationError("Payments are allocated to this bill. Reverse those allocations first.");
        if (cmpMoney(m2(fresh.adjustedAmount), "0") > 0) throw new ValidationError("Approved credit/debit notes exist against this bill. Cancel them first.");
        const refs = fresh.status === "APPROVED" && fresh.poId ? await matchRefs(orgId, fresh.poId, tx) : null;
        if (fresh.status === "APPROVED" && refs) applyBilled(tx, orgId, fresh, refs, -1);
        tx.update(bRef, { status: "CANCELLED", statusNote: opts.note ?? null, version: FieldValue.increment(1), updatedAt: nowTs() });
        // The supplier invoice number is free again.
        tx.delete(guardRef(orgId, fresh.partyId, fresh.invoiceKey));
        log(tx, "Cancelled");
      }) as never;
    }
  }
};

// ─────────────────────────── Queries ───────────────────────────

export const billVersion: Api["billVersion"] = async (organizationId, id) => {
  const s = await ref(organizationId, COL.supplierBills, id).get();
  if (!s.exists) throw new NotFoundError("Supplier bill");
  return s.get("version") as number;
};

const todayStr = () => startOfToday().toISOString().slice(0, 10);
const nameOf = (users: Awaited<ReturnType<typeof usersById>>, id: string | null | undefined) => (id ? { id, fullName: users.get(id)?.fullName ?? "—" } : null);

export const getBill: Api["getBill"] = async (actor, id) => {
  requirePermission(actor, "bills.view");
  const orgId = actor.organizationId;
  const b = await loadScoped(actor, id);
  const [parties, proj, users, ibs, allocSnap, noteSnap, poSnap] = await Promise.all([
    partiesById(orgId), projectRefs(orgId), usersById(orgId), itemBrandsById(orgId),
    col(orgId, COL.paymentAllocations).where("supplierBillId", "==", id).get(),
    col(orgId, COL.adjustmentNotes).where("supplierBillId", "==", id).get(),
    b.poId ? ref(orgId, COL.purchaseOrders, b.poId).get() : Promise.resolve(null),
  ]);
  const payIds = [...new Set(allocSnap.docs.map((a) => a.get("paymentId") as string))];
  const pays = payIds.length ? await adminDb().getAll(...payIds.map((p) => ref(orgId, COL.payments, p))) : [];
  const payById = new Map(pays.filter((p) => p.exists).map((p) => [p.id, p]));
  const poLineById = new Map(((poSnap?.get("lines") ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
  const grnIds = [...new Set(((b.lines ?? []) as DocumentData[]).filter((l) => l.grnLineId).map((l) => l.grnLineId as string))];
  const grnLineInfo = new Map<string, { id: string; acceptedQty: string; billedQty: string; grn: { id: string; number: string } }>();
  if (grnIds.length && b.poId) {
    const gs = await col(orgId, COL.grns).where("poId", "==", b.poId).get();
    for (const g of gs.docs) for (const l of (g.get("lines") ?? []) as DocumentData[]) if (grnIds.includes(l.id)) grnLineInfo.set(l.id, { id: l.id, acceptedQty: q3(l.acceptedQty), billedQty: q3(l.billedQty), grn: { id: g.id, number: g.get("number") } });
  }
  const party = parties.get(b.partyId);
  const pr = proj(b.projectId);
  const manager = can(actor, "bills.manage") || can(actor, "bills.approve");
  const ex = exceptionsOf(b.exceptions ?? null);
  const outstanding = billOutstanding(b);
  const payable = isBillOpen(b.status);
  const overdue = payable && !!b.dueDate && b.dueDate < todayStr();
  const allocations = allocSnap.docs.map((a) => { const p = payById.get(a.get("paymentId")); return { id: a.id, organizationId: orgId, paymentId: a.get("paymentId"), supplierBillId: id, clientInvoiceId: null, amount: m2(a.get("amount")), allocatedById: a.get("allocatedById"), allocatedAt: toDateReq(a.get("allocatedAt")), reversedAt: a.get("reversedAt") ? toDateReq(a.get("reversedAt")) : null, reversedById: a.get("reversedById") ?? null, reverseReason: a.get("reverseReason") ?? null, payment: p ? { id: p.id, number: p.get("number"), paymentDate: day(p.get("paymentDate"))!, mode: p.get("mode"), reference: p.get("reference") ?? null, status: p.get("status") } : null, allocatedBy: nameOf(users, a.get("allocatedById")), reversedBy: nameOf(users, a.get("reversedById")) }; }).sort((x, y) => y.allocatedAt.getTime() - x.allocatedAt.getTime());
  const notes = noteSnap.docs.map((n) => ({ id: n.id, number: n.get("number"), noteType: n.get("noteType"), status: n.get("status"), total: m2(n.get("total")), noteDate: day(n.get("noteDate"))!, reason: n.get("reason"), _c: toDateReq(n.get("createdAt")).getTime() })).sort((x, y) => y._c - x._c).map(({ _c, ...x }) => x);
  return {
    bill: {
      ...b,
      invoiceDate: day(b.invoiceDate)!, dueDate: day(b.dueDate), submittedAt: b.submittedAt ? toDateReq(b.submittedAt) : null, approvedAt: b.approvedAt ? toDateReq(b.approvedAt) : null, createdAt: toDateReq(b.createdAt), updatedAt: toDateReq(b.updatedAt),
      taxable: m2(b.taxable), cgst: m2(b.cgst), sgst: m2(b.sgst), igst: m2(b.igst), charges: m2(b.charges), roundOff: m2(b.roundOff), total: m2(b.total), tdsRate: b.tdsRate === null || b.tdsRate === undefined ? null : p2(b.tdsRate), tdsAmount: m2(b.tdsAmount), netPayable: m2(b.netPayable), paidAmount: m2(b.paidAmount), adjustedAmount: m2(b.adjustedAmount), chargesGstRate: p2(b.chargesGstRate),
      project: pr ? { id: pr.id, code: pr.code, name: pr.name } : null,
      party: party ? { id: party.id, code: party.code, name: party.name, gstin: party.gstin, stateCode: party.stateCode, address: party.address, city: party.city, phone: party.phone, email: party.email, whatsappNumber: party.whatsappNumber } : { id: b.partyId, code: "", name: "—", gstin: null, stateCode: null, address: null, city: null, phone: null, email: null, whatsappNumber: null },
      po: poSnap?.exists ? { id: poSnap.id, number: poSnap.get("number"), status: poSnap.get("status"), taxMode: poSnap.get("taxMode"), total: m2(poSnap.get("total")) } : null,
      createdBy: nameOf(users, b.createdById) ?? { id: b.createdById, fullName: "—" }, submittedBy: nameOf(users, b.submittedById), approvedBy: nameOf(users, b.approvedById),
      exceptionList: ex.list,
      lines: ((b.lines ?? []) as DocumentData[]).slice().sort((x, y) => x.lineNo - y.lineNo).map((l) => {
        const pl = l.poLineId ? poLineById.get(l.poLineId) : null;
        const ib = l.itemBrandId ? ibs.get(l.itemBrandId) : null;
        return { ...l, billId: id, quantity: q3(l.quantity), rate: r4(l.rate), discountPct: p2(l.discountPct), gstRate: p2(l.gstRate), taxable: m2(l.taxable), taxAmount: m2(l.taxAmount), total: m2(l.total),
          poLine: pl ? { id: pl.id, lineNo: pl.lineNo, rate: r4(pl.rate), quantity: q3(pl.quantity), acceptedQty: q3(pl.acceptedQty), billedQty: q3(pl.billedQty), unit: pl.unit } : null,
          grnLine: l.grnLineId ? (grnLineInfo.get(l.grnLineId) ?? null) : null,
          itemBrand: ib ? { item: { name: ib.item.name, unit: ib.item.unit }, brand: { name: ib.brand.name } } : null };
      }),
      allocations, adjustmentNotes: notes,
    },
    outstanding, overdue,
    can: {
      edit: can(actor, "bills.manage") && ["DRAFT", "REJECTED"].includes(b.status),
      submit: can(actor, "bills.manage") && ["DRAFT", "REJECTED"].includes(b.status),
      approve: b.status === "PENDING_APPROVAL" && manager,
      override: ["PENDING_APPROVAL", "DRAFT", "REJECTED"].includes(b.status) && manager && can(actor, "bills.override_match"),
      approveBlockedReason: null as string | null,
      cancel: (b.status === "APPROVED" ? isSuperAdmin(actor) : manager) && ["DRAFT", "PENDING_APPROVAL", "REJECTED", "APPROVED"].includes(b.status) && cmpMoney(m2(b.paidAmount), "0") === 0 && cmpMoney(m2(b.adjustedAmount), "0") === 0,
      requestChange: !isSuperAdmin(actor) && manager && ["APPROVED", "PARTIALLY_PAID", "PAID"].includes(b.status),
      pay: can(actor, "payments.manage") && payable && cmpMoney(outstanding, "0") > 0,
      note: can(actor, "bills.manage") && payable && cmpMoney(outstanding, "0") > 0,
    },
  } as unknown as Awaited<ReturnType<Api["getBill"]>>;
};

export const listBills: Api["listBills"] = async (actor, raw) => {
  requirePermission(actor, "bills.view");
  const q = billListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  let query: FirebaseFirestore.Query = col(orgId, COL.supplierBills);
  if (q.projectId) query = query.where("projectId", "==", q.projectId);
  if (q.partyId) query = query.where("partyId", "==", q.partyId);
  const [snap, visible, parties, proj] = await Promise.all([query.get(), scopeFilter(actor), partiesById(orgId), projectRefs(orgId)]);
  const base = snap.docs.map(withId).filter((d) => visible(d.projectId));
  const today = todayStr();
  const poIds = [...new Set(base.map((d) => d.poId).filter(Boolean))] as string[];
  const pos = poIds.length ? await adminDb().getAll(...poIds.map((p) => ref(orgId, COL.purchaseOrders, p))) : [];
  const poNo = new Map(pos.filter((p) => p.exists).map((p) => [p.id, p.get("number") as string]));
  const views: Record<string, (d: D) => boolean> = {
    exceptions: (d) => d.matchStatus === "EXCEPTION" && ["DRAFT", "PENDING_APPROVAL", "REJECTED"].includes(d.status),
    overdue: (d) => isBillOpen(d.status) && !!d.dueDate && d.dueDate < today,
    unpaid: (d) => isBillOpen(d.status),
    approval: (d) => d.status === "PENDING_APPROVAL",
  };
  const rows = base
    .filter((d) => (!q.status || d.status === q.status) && (!q.view || views[q.view]!(d)) && (!q.q || has(d.number, q.q) || has(d.supplierInvoiceNo, q.q) || has(parties.get(d.partyId)?.name, q.q) || has(poNo.get(d.poId), q.q)))
    .sort((a, b) => String(b.invoiceDate).localeCompare(String(a.invoiceDate)) || toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime());
  const sumOwed = (ds: D[]) => addMoney("0.00", ...ds.map(billOutstanding));
  const byStatus: Record<string, number> = {};
  for (const d of base) byStatus[d.status] = (byStatus[d.status] ?? 0) + 1;
  const overdueRows = base.filter(views.overdue!);
  return {
    total: rows.length, page: q.page, pageSize: q.pageSize, query: q,
    rows: rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize).map((r) => {
      const pr = proj(r.projectId);
      return { id: r.id, number: r.number, supplierInvoiceNo: r.supplierInvoiceNo, invoiceDate: iso(r.invoiceDate)!, dueDate: iso(r.dueDate), status: r.status, matchStatus: r.matchStatus, total: m2(r.total), outstanding: isBillOpen(r.status) ? billOutstanding(r) : "0.00", overdue: isBillOpen(r.status) && !!r.dueDate && r.dueDate < today, party: { id: r.partyId, name: parties.get(r.partyId)?.name ?? "—" }, project: pr ? { id: pr.id, code: pr.code } : null, po: r.poId ? { id: r.poId, number: poNo.get(r.poId) ?? "—" } : null };
    }),
    byStatus, exceptions: base.filter(views.exceptions!).length, overdueCount: overdueRows.length, overdueValue: sumOwed(overdueRows), unpaidValue: sumOwed(base.filter(views.unpaid!)),
  } as unknown as Awaited<ReturnType<Api["listBills"]>>;
};

export const billAccess: Api["billAccess"] = async (actor, id): Promise<EntityAccess | null> => {
  if (!can(actor, "bills.view")) return null;
  const s = await ref(actor.organizationId, COL.supplierBills, id).get();
  if (!s.exists || !(await scopeFilter(actor))(s.get("projectId"))) return null;
  return { projectId: s.get("projectId") ?? null, label: `${s.get("number")} (${s.get("supplierInvoiceNo")})`, canView: true, canUpload: can(actor, "bills.manage") || can(actor, "bills.approve"), locked: !["DRAFT", "REJECTED", "PENDING_APPROVAL"].includes(s.get("status")) };
};

export const billablePoOptions: Api["billablePoOptions"] = async (actor) => {
  requirePermission(actor, "bills.manage");
  const orgId = actor.organizationId;
  const [settings, snap, visible, parties, proj] = await Promise.all([getCommercialSettingsFs(orgId), col(orgId, COL.purchaseOrders).where("status", "in", OPEN_PO).get(), scopeFilter(actor), partiesById(orgId), projectRefs(orgId)]);
  return snap.docs
    .map(withId)
    .filter((p) => visible(p.projectId) && ((p.lines ?? []) as DocumentData[]).some((l) => cmpQty(settings.billMatchMode === "THREE_WAY" ? q3(l.acceptedQty) : q3(l.quantity), q3(l.billedQty)) > 0))
    .sort((a, b) => String(b.orderDate).localeCompare(String(a.orderDate)))
    .slice(0, 500)
    .map((p) => ({ id: p.id, number: p.number as string, supplier: parties.get(p.partyId)?.name ?? "—", projectId: (p.projectId ?? null) as string | null, project: proj(p.projectId)?.code ?? null, total: m2(p.total), orderDate: iso(p.orderDate)! }));
};

export const billPrefillFromPo: Api["billPrefillFromPo"] = async (actor, poId) => {
  requirePermission(actor, "bills.manage");
  const orgId = actor.organizationId;
  const refs = await matchRefs(orgId, poId);
  const po = refs.po;
  if (!(await scopeFilter(actor))(po.projectId)) throw new NotFoundError("Purchase order");
  if (!OPEN_PO.includes(po.status)) throw new ForbiddenError(`${po.number} is not approved yet, so it cannot be billed.`);
  const [settings, partyDoc, proj, ibs] = await Promise.all([getCommercialSettingsFs(orgId), loadAll(orgId, COL.parties).then((m) => m.get(po.partyId)), projectRefs(orgId), itemBrandsById(orgId)]);
  const grnByPoLine = new Map<string, GrnLineRef[]>();
  for (const g of refs.grnLines) if (g.poLineId) grnByPoLine.set(g.poLineId, [...(grnByPoLine.get(g.poLineId) ?? []), g]);
  const lines: { poLineId: string; grnLineId: string | null; itemBrandId: string; description: string; hsnCode: string | null; unit: string; quantity: string; rate: string; discountPct: string; gstRate: string; note: string }[] = [];
  for (const pl of ((po.lines ?? []) as DocumentData[]).slice().sort((a, b) => a.lineNo - b.lineNo)) {
    const name = ibs.get(pl.itemBrandId)?.label ?? "Item";
    const ref0 = refs.poLines.find((p) => p.id === pl.id)!;
    const base = { poLineId: pl.id as string, itemBrandId: pl.itemBrandId as string, hsnCode: (pl.hsnCode ?? null) as string | null, unit: pl.unit as string, rate: r4(pl.rate), discountPct: p2(pl.discountPct), gstRate: String(Number(p2(pl.gstRate))) };
    if (settings.billMatchMode === "THREE_WAY") {
      for (const g of grnByPoLine.get(pl.id) ?? []) {
        const q = billableQty("THREE_WAY", ref0, g);
        if (cmpQty(q, "0") > 0) lines.push({ ...base, grnLineId: g.id, description: name, quantity: q, note: `${g.grnNumber}: accepted ${g.acceptedQty}, already billed ${g.billedQty}` });
      }
    } else {
      const q = billableQty("TWO_WAY", ref0);
      if (cmpQty(q, "0") > 0) lines.push({ ...base, grnLineId: null, description: name, quantity: q, note: `Ordered ${q3(pl.quantity)}, already billed ${q3(pl.billedQty)}` });
    }
  }
  const pr = proj(po.projectId);
  return {
    po: { id: po.id, number: po.number, taxMode: po.taxMode, total: m2(po.total) },
    project: pr ? { id: pr.id, code: pr.code, name: pr.name } : null,
    party: { id: po.partyId, name: partyDoc?.name ?? "—", gstin: partyDoc?.gstin ?? null, stateCode: partyDoc?.stateCode ?? null, tdsSection: partyDoc?.tdsSection ?? null, tdsRate: typeof partyDoc?.tdsRate === "number" ? p2(partyDoc.tdsRate) : null, paymentTermsDays: partyDoc?.paymentTermsDays ?? null },
    mode: settings.billMatchMode, rateTolerancePct: settings.rateTolerancePct, companyState: settings.stateCode, lines, poLines: refs.poLines, grnLines: refs.grnLines, charges: m2(po.charges), chargesGstRate: p2(po.chargesGstRate),
  } as unknown as Awaited<ReturnType<Api["billPrefillFromPo"]>>;
};

export const outstandingBills: Api["outstandingBills"] = async (actor, partyId, projectId, opts = {}) => {
  requirePermission(actor, "payments.view");
  const orgId = actor.organizationId;
  const [snap, visible, proj] = await Promise.all([col(orgId, COL.supplierBills).where("partyId", "==", partyId).where("status", "in", ["APPROVED", "PARTIALLY_PAID"]).get(), scopeFilter(actor), projectRefs(orgId)]);
  return snap.docs
    .map(withId)
    .filter((b) => visible(b.projectId) && (projectId ? b.projectId === projectId : opts.generalStock ? !b.projectId : true))
    .sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || String(a.invoiceDate).localeCompare(String(b.invoiceDate)))
    .map((r) => ({ id: r.id, number: r.number as string, ref: r.supplierInvoiceNo as string, date: iso(r.invoiceDate)!, dueDate: iso(r.dueDate), net: m2(r.netPayable), outstanding: billOutstanding(r), project: proj(r.projectId)?.code ?? null }))
    .filter((r) => cmpMoney(r.outstanding, "0") > 0);
};

export type { MatchException };
