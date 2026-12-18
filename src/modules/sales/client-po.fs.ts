import "server-only";
import { FieldValue, type DocumentData, type Transaction } from "firebase-admin/firestore";
import type { z } from "zod";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, col, lower, newId, nowTs, paginate, ref, str, toDate, toDateReq } from "@/lib/firebase/store";
import { addMoney, addQty, cmpMoney, cmpQty, pctOf, subMoney, subQty, taxModeFor } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { isSuperAdmin, parseInput, requireAnyPermission, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import { assertProjectUsableFs, assertTransition, dec, enc, getCommercialSettingsFs, itemBrandsById, partiesById, projectRefs, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { priceDocument } from "@/modules/commercial/pricing";
import type { Api } from "./client-po.types";
import { cpoSchema, listQuerySchema } from "./client-po.shared";
import { raSettlementFs } from "./ra-settlement.fs";
import { RA_CERTIFIED } from "./shared";
import { cpoLineBilledFs, readSoBills } from "./so-running-bill.fs";
import { decM, decOptM, decP, loadClientFs, partySelect, soQtyByLineFs, userRefs, type D } from "./fs-shared";

/**
 * Client purchase orders on Firestore — `clientPos/{id}` (ClientPo + embedded `lines[]` ClientPoLine
 * + `milestones[]` ClientPoMilestone, percent at pct ×100) and `clientPoRevisions/{id}`.
 * Optional reference: Sales Orders may draw quantities from a contract line, never above it
 * (ceiling enforced with the contract + its orders read in the same transaction).
 * Running-bill consumption of contract lines belongs to billing (not on Firestore yet): 0.
 */

type CpoData = z.output<typeof cpoSchema>;
const EDITABLE = ["DRAFT", "REJECTED"] as const;
const cpoRef = (orgId: string, id: string) => ref(orgId, COL.clientPos, id);

async function loadScoped(actor: Actor, id: string): Promise<D> {
  const s = await cpoRef(actor.organizationId, id).get();
  if (!s.exists || !(await requiredScopeFilter(actor))(s.get("projectId"))) throw new NotFoundError("Client PO");
  return { ...s.data()!, id: s.id };
}

async function buildCpoFs(actor: Actor, data: CpoData) {
  const party = await loadClientFs(actor, data.partyId);
  const settings = await getCommercialSettingsFs(actor.organizationId);
  const placeOfSupply = data.placeOfSupply ?? party.stateCode;
  const mode = taxModeFor(settings.stateCode, placeOfSupply);
  if (data.startDate && data.endDate && data.endDate < data.startDate) throw new ValidationError("End date is before the start date.", { endDate: "Before start date." });
  // Catalogue lines: the ticked brands must all belong to the line's item (the item follows from them when not given).
  const ibs = await itemBrandsById(actor.organizationId);
  const withBrands = data.lines.map((l, i) => {
    const allowed = [...new Set(l.allowedItemBrandIds ?? [])];
    for (const x of allowed) if (!ibs.has(x)) throw new ValidationError("An item – brand no longer exists.", { [`lines.${i}.itemBrandId`]: "Not found." });
    const itemId = l.itemId ?? (allowed[0] ? ibs.get(allowed[0])!.itemId : null);
    if (allowed.some((x) => ibs.get(x)!.itemId !== itemId)) throw new ValidationError("All brands ticked on a line must belong to the same item.", { [`lines.${i}.itemBrandId`]: "Brands of different items." });
    return { ...l, itemId, allowedItemBrandIds: allowed };
  });
  const priced = priceDocument(withBrands, mode, {});
  if (cmpMoney(data.advanceAmount, priced.totals.total) > 0) throw new ValidationError("Advance cannot exceed the contract value.", { advanceAmount: "More than the contract total." });
  let pctSum = "0";
  data.milestones.forEach((m, i) => {
    if (!m.percent && !m.amount) throw new ValidationError("Each milestone needs a percent or an amount.", { [`milestones.${i}.percent`]: "Percent or amount required." });
    if (m.percent) pctSum = addMoney(pctSum, m.percent);
  });
  if (cmpMoney(pctSum, "100") > 0) throw new ValidationError("Milestone percentages add up to more than 100%.", { milestones: "Over 100%." });
  const header = {
    projectId: data.projectId,
    partyId: party.id,
    partyName: party.name,
    clientPoNumber: data.clientPoNumber,
    poDate: data.poDate,
    startDate: data.startDate,
    endDate: data.endDate,
    scope: data.scope,
    paymentTerms: data.paymentTerms ?? (party.paymentTermsDays !== null ? `${party.paymentTermsDays} days from invoice` : null),
    deliveryTerms: data.deliveryTerms,
    retentionPct: enc.pct(data.retentionPct),
    advanceAmount: enc.money(data.advanceAmount),
    advanceRecoveryPct: enc.pct(data.advanceRecoveryPct),
    taxMode: mode,
    placeOfSupply,
    taxable: enc.money(priced.totals.taxable),
    taxAmount: enc.money(priced.totals.tax),
    total: enc.money(priced.totals.total),
    notes: data.notes,
  };
  const lines = priced.lines.map((l, i) => ({ id: l.id ?? newId(), isNew: !l.id, lineNo: i + 1, boqRef: l.boqRef, description: l.description, itemId: l.itemId, allowedItemBrandIds: l.allowedItemBrandIds, hsnSac: l.hsnSac, unit: l.unit, quantity: enc.qty(l.quantity), rate: enc.rate(l.rate), discountPct: enc.pct(l.discountPct), gstRate: enc.pct(l.gstRate), taxable: enc.money(l.amounts.taxable), taxAmount: enc.money(l.amounts.tax), total: enc.money(l.amounts.total) }));
  const milestones = data.milestones.map((m, i) => ({ id: m.id ?? newId(), sortOrder: i, name: m.name, percent: m.percent ? enc.pct(m.percent) : null, amount: m.amount ? enc.money(m.amount) : m.percent ? enc.money(pctOf(priced.totals.total, m.percent)) : null, dueDate: m.dueDate, status: "PENDING" }));
  return { header, lines, milestones, party, total: priced.totals.total };
}

/** Duplicate client PO number for the client (case-insensitive, live contracts). */
async function assertNotDuplicate(tx: Transaction, orgId: string, partyId: string, clientPoNumber: string, exceptId?: string) {
  const snap = await tx.get(col(orgId, COL.clientPos).where("partyId", "==", partyId));
  const dup = snap.docs.find((d) => d.id !== exceptId && d.get("status") !== "CANCELLED" && lower(d.get("clientPoNumber")) === lower(clientPoNumber));
  if (dup) throw new ValidationError(`Client PO number "${clientPoNumber}" is already recorded for this client (${dup.get("number")}).`, { clientPoNumber: "Already recorded." });
}

const strip = <T extends { isNew?: boolean }>(l: T) => {
  const rest: Omit<T, "isNew"> & { isNew?: boolean } = { ...l };
  delete rest.isNew;
  return rest;
};

export const createClientPo: Api["createClientPo"] = async (actor, input) => {
  requirePermission(actor, "cpo.manage");
  const data = parseInput(cpoSchema, input);
  const project = await assertProjectUsableFs(actor, data.projectId);
  const orgId = actor.organizationId;
  const { header, lines, milestones, party, total } = await buildCpoFs(actor, data);
  const id = newId();
  const doc = await adminDb().runTransaction(async (tx) => {
    await assertNotDuplicate(tx, orgId, party.id, header.clientPoNumber);
    const number = await allocateDocNumber(tx, orgId, "CPO", new Date(`${header.poDate}T00:00:00.000Z`));
    const now = nowTs();
    const d = { organizationId: orgId, number, ...header, projectCode: project.code, originalTotal: null, originalTaxable: null, revision: 0, status: "DRAFT", statusNote: null, version: 1, createdById: actor.id, submittedById: null, submittedAt: null, approvedById: null, approvedAt: null, createdAt: now, updatedAt: now, lines: lines.map(strip), milestones };
    tx.create(cpoRef(orgId, id), d);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "cpo.created", entityType: "client_po", entityId: id, projectId: data.projectId, summary: `Recorded client PO ${header.clientPoNumber} (${number}) from ${party.name} for ${project.code} – ₹${total}` });
    return d;
  });
  return { ...doc, id, total: decM(doc.total) } as unknown as Awaited<ReturnType<Api["createClientPo"]>>;
};

export const updateClientPo: Api["updateClientPo"] = async (actor, id, version, input) => {
  requirePermission(actor, "cpo.manage");
  const data = parseInput(cpoSchema, input);
  const before = await loadScoped(actor, id);
  if (!(EDITABLE as readonly string[]).includes(before.status)) throw new ValidationError("Only draft or rejected client POs can be edited. Use Amend for an active contract.");
  await assertProjectUsableFs(actor, data.projectId);
  const orgId = actor.organizationId;
  const built = await buildCpoFs(actor, data);
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(cpoRef(orgId, id));
    assertTransition(snap.data(), EDITABLE, version, "client PO");
    const cur = snap.data()!;
    const soQty = await soQtyByLineFs(tx, orgId, id);
    const billedQty = await cpoLineBilledFs(tx, orgId, id);
    for (const [k, v] of billedQty) if (cmpQty(v, soQty.get(k) ?? "0") > 0) soQty.set(k, v);
    if ((data.projectId !== cur.projectId || data.partyId !== cur.partyId) && (await tx.get(col(orgId, COL.salesOrders).where("clientPoId", "==", id).limit(1))).size) throw new ValidationError("Client and project cannot change once sales orders or running bills exist.");
    await assertNotDuplicate(tx, orgId, built.party.id, built.header.clientPoNumber, id);
    const existing = new Map(((cur.lines ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
    const kept = new Set<string>();
    for (const l of built.lines) {
      if (l.isNew) continue;
      const old = existing.get(l.id);
      if (!old) throw new ValidationError("A line does not belong to this client PO.");
      kept.add(old.id);
      const floor = soQty.get(old.id) ?? "0";
      if (cmpQty(dec.qty(l.quantity), floor) < 0) throw new ValidationError(`Line ${l.lineNo}: quantity cannot be below what is already ordered or billed (${floor}).`, { [`lines.${l.lineNo - 1}.quantity`]: `Minimum ${floor}.` });
    }
    for (const old of existing.values()) {
      if (kept.has(old.id)) continue;
      if (cmpQty(soQty.get(old.id) ?? "0", "0") > 0) throw new ValidationError(`Line ${old.lineNo} is already used by a sales order, running bill or invoice and cannot be removed.`);
    }
    tx.update(snap.ref, { ...built.header, status: "DRAFT", statusNote: (cur.revision ?? 0) > 0 ? (cur.statusNote ?? null) : null, lines: built.lines.map(strip), milestones: built.milestones.map((m) => ({ ...m, status: ((cur.milestones ?? []) as DocumentData[]).find((x) => x.id === m.id)?.status ?? "PENDING" })), version: FieldValue.increment(1), updatedAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "cpo.updated", entityType: "client_po", entityId: id, projectId: data.projectId, summary: `Edited client PO ${cur.number}${cur.revision ? ` (revision ${cur.revision})` : ""} – ₹${built.total}` });
  });
};

export const clientPoAction: Api["clientPoAction"] = async (actor, id, action, opts) => {
  const cpo = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const log = (tx: Transaction, verb: string, extra = "") => auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `cpo.${action}`, entityType: "client_po", entityId: id, projectId: cpo.projectId, summary: `${verb} client PO ${cpo.number}${extra}${opts.note ? ` – ${opts.note}` : ""}` });
  const need = (cond: unknown, msg: string) => {
    if (!cond) throw new ValidationError(msg, { note: msg });
  };
  const run = (from: readonly string[], fn: (tx: Transaction, cur: DocumentData) => Promise<void> | void) =>
    adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(cpoRef(orgId, id));
      assertTransition(snap.data(), from, opts.version, "client PO");
      await fn(tx, snap.data()!);
    });
  const upd = (tx: Transaction, data: Record<string, unknown>) => tx.update(cpoRef(orgId, id), { ...data, version: FieldValue.increment(1), updatedAt: nowTs() });
  switch (action) {
    case "submit":
    case "approve":
    case "reject":
      requireAnyPermission(actor, ["cpo.manage", "cpo.approve"]);
      if (action === "reject") need(opts.note, "Give a reason for returning it.");
      if (action === "reject") return run(["PENDING_APPROVAL"], (tx) => (upd(tx, { status: "REJECTED", statusNote: opts.note }), log(tx, "Rejected")));
      return run(action === "submit" ? EDITABLE : ["PENDING_APPROVAL"], (tx, cur) => {
        const now = nowTs();
        upd(tx, { status: "ACTIVE", ...(action === "submit" ? { submittedById: actor.id, submittedAt: now } : {}), approvedById: actor.id, approvedAt: now, statusNote: null, ...(cur.originalTotal === null || cur.originalTotal === undefined ? { originalTotal: cur.total, originalTaxable: cur.taxable } : {}) });
        log(tx, "Finalized", ` (₹${dec.money(cur.total)})`);
      });
    case "amend":
    case "variation":
      requireSuperAdmin(actor, "amend an active client PO");
      need(opts.note, action === "variation" ? "Describe the variation (scope / quantity change)." : "Give the reason for the amendment.");
      return run(["ACTIVE"], (tx, cur) => {
        tx.create(ref(orgId, COL.clientPoRevisions, newId()), { organizationId: orgId, clientPoId: id, revision: cur.revision ?? 0, snapshot: JSON.parse(JSON.stringify(cur)), reason: opts.note, isVariation: action === "variation", createdById: actor.id, createdAt: nowTs() });
        upd(tx, { status: "DRAFT", revision: (cur.revision ?? 0) + 1, approvedById: null, approvedAt: null, submittedById: null, submittedAt: null, statusNote: `${action === "variation" ? "Variation" : "Amendment"} ${(cur.revision ?? 0) + 1}: ${opts.note}` });
        log(tx, action === "variation" ? "Opened variation" : "Opened amendment", ` ${(cur.revision ?? 0) + 1} of`);
      });
    case "close":
      requireSuperAdmin(actor, "close a client PO");
      need(opts.note, "Give a reason for closing.");
      return run(["ACTIVE", "COMPLETED"], async (tx) => {
        const own = await tx.get(col(orgId, COL.raBills).where("clientPoId", "==", id));
        if (own.docs.some((d) => ["DRAFT", "INTERNAL_REVIEW", "SUBMITTED", "DISPUTED"].includes(d.get("status")))) throw new ValidationError("Running bills are still in progress on this contract. Certify or cancel them first.");
        upd(tx, { status: "CLOSED", statusNote: opts.note });
        log(tx, "Closed");
      });
    case "cancel":
      if (cpo.status === "ACTIVE") requireSuperAdmin(actor, "cancel an active client PO");
      else requireAnyPermission(actor, ["cpo.manage", "cpo.approve"]);
      need(opts.note, "Give a reason for cancelling.");
      return run(["DRAFT", "PENDING_APPROVAL", "REJECTED", "ACTIVE"], async (tx) => {
        const [sos, own] = await Promise.all([tx.get(col(orgId, COL.salesOrders).where("clientPoId", "==", id)), tx.get(col(orgId, COL.raBills).where("clientPoId", "==", id))]);
        if (own.docs.some((d) => d.get("status") !== "CANCELLED")) throw new ValidationError("This contract has been billed (running bills exist), so it cannot be cancelled. Close it instead.");
        if (sos.docs.some((d) => d.get("status") !== "CANCELLED")) throw new ValidationError("Sales orders exist against this contract. Cancel them first, or close the contract.");
        upd(tx, { status: "CANCELLED", statusNote: opts.note });
        log(tx, "Cancelled");
      });
  }
};

export const setMilestoneStatus: Api["setMilestoneStatus"] = async (actor, milestoneId, status) => {
  requirePermission(actor, "cpo.manage");
  if (!["PENDING", "BILLED", "RECEIVED"].includes(status)) throw new ValidationError("Invalid milestone status.");
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const all = await col(orgId, COL.clientPos).get();
  const owner = all.docs.find((d) => visible(d.get("projectId")) && ((d.get("milestones") ?? []) as DocumentData[]).some((m) => m.id === milestoneId));
  if (!owner) throw new NotFoundError("Milestone");
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(owner.ref);
    const ms = (snap.get("milestones") ?? []) as DocumentData[];
    const m = ms.find((x) => x.id === milestoneId)!;
    tx.update(owner.ref, { milestones: ms.map((x) => (x.id === milestoneId ? { ...x, status } : x)), updatedAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "cpo.milestone", entityType: "client_po", entityId: owner.id, projectId: snap.get("projectId"), summary: `Milestone "${m.name}" on ${snap.get("number")} marked ${status.toLowerCase()}` });
  });
};

// ─────────────────────────── Queries ───────────────────────────

export const getClientPo: Api["getClientPo"] = async (actor, id) => {
  requirePermission(actor, "cpo.view");
  const cpo = await loadScoped(actor, id);
  const orgId = actor.organizationId;
  const [parties, projectOf, user, soSnap, revSnap, names] = await Promise.all([partiesById(orgId), projectRefs(orgId), userRefs(orgId), col(orgId, COL.salesOrders).where("clientPoId", "==", id).get(), col(orgId, COL.clientPoRevisions).where("clientPoId", "==", id).get(), itemBrandsById(orgId)]);
  const manage = can(actor, "cpo.manage") || can(actor, "cpo.approve");
  const sos = soSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as D);
  const progress = new Map<string, { ordered: string; delivered: string; claimed: string; certified: string }>();
  for (const so of sos) {
    if (so.status === "CANCELLED") continue;
    for (const l of (so.lines ?? []) as DocumentData[]) {
      if (!l.clientPoLineId) continue;
      const g = progress.get(l.clientPoLineId) ?? { ordered: "0", delivered: "0", claimed: "0", certified: "0" };
      g.ordered = addQty(g.ordered, dec.qty(l.quantity));
      g.delivered = addQty(g.delivered, subQty(dec.qty(l.deliveredQty), dec.qty(l.returnedQty)));
      progress.set(l.clientPoLineId, g);
    }
  }
  // Running bills of this contract: its own (legacy client-PO bills) and those raised on its sales orders.
  const ownBills = (await col(orgId, COL.raBills).where("clientPoId", "==", id).get()).docs.map((d) => ({ ...d.data(), id: d.id }) as D).sort((a, b) => (b.raNumber ?? 0) - (a.raNumber ?? 0));
  const cpoLineOf = new Map<string, string>();
  for (const so of sos) for (const l of (so.lines ?? []) as DocumentData[]) if (l.clientPoLineId) cpoLineOf.set(l.id as string, l.clientPoLineId as string);
  const soBills = (await Promise.all(sos.map((so) => readSoBills(null, orgId, so.id)))).flat();
  const isCert = (st: unknown) => (RA_CERTIFIED as readonly string[]).includes(String(st));
  for (const b of [...ownBills, ...soBills]) {
    if (b.status === "CANCELLED") continue;
    for (const l of (b.lines ?? []) as DocumentData[]) {
      const key = (l.clientPoLineId as string | null) ?? (l.soLineId ? cpoLineOf.get(l.soLineId as string) : undefined);
      if (!key) continue;
      const g = progress.get(key) ?? { ordered: "0", delivered: "0", claimed: "0", certified: "0" };
      if (isCert(b.status)) g.certified = addQty(g.certified, dec.qty(l.certifiedQty));
      else g.claimed = addQty(g.claimed, dec.qty(l.claimedQty));
      progress.set(key, g);
    }
  }
  const billed = await cpoLineBilledFs(null, orgId, id);
  const settlement = await raSettlementFs(orgId, cpo.projectId);
  const mine = ownBills.map((r) => settlement.bills.get(r.id)).filter((b): b is NonNullable<typeof b> => !!b);
  const received = addMoney("0.00", ...mine.map((b) => b.paid));
  const outstanding = addMoney("0.00", ...mine.map((b) => (cmpMoney(b.due, b.paid) > 0 ? subMoney(b.due, b.paid) : "0.00")));
  const certifiedTotal = ownBills.filter((r) => isCert(r.status)).reduce((a, r) => addMoney(a, dec.money(r.certifiedAmount)), "0.00");
  const anyBilled = ownBills.some((r) => r.status !== "CANCELLED") || soBills.some((r) => r.status !== "CANCELLED");
  const total = dec.money(cpo.total);
  const original = cpo.originalTotal === null || cpo.originalTotal === undefined ? null : dec.money(cpo.originalTotal);
  const project = projectOf(cpo.projectId);
  return {
    cpo: {
      id,
      organizationId: orgId,
      number: cpo.number,
      clientPoNumber: cpo.clientPoNumber,
      projectId: cpo.projectId,
      partyId: cpo.partyId,
      poDate: toDateReq(cpo.poDate),
      startDate: toDate(cpo.startDate),
      endDate: toDate(cpo.endDate),
      scope: str(cpo.scope),
      paymentTerms: str(cpo.paymentTerms),
      deliveryTerms: str(cpo.deliveryTerms),
      taxMode: cpo.taxMode,
      placeOfSupply: str(cpo.placeOfSupply),
      originalTaxable: decOptM(cpo.originalTaxable),
      revision: cpo.revision ?? 0,
      status: cpo.status,
      statusNote: str(cpo.statusNote),
      notes: str(cpo.notes),
      version: cpo.version ?? 1,
      createdById: cpo.createdById,
      submittedById: str(cpo.submittedById),
      submittedAt: toDate(cpo.submittedAt),
      approvedById: str(cpo.approvedById),
      approvedAt: toDate(cpo.approvedAt),
      createdAt: toDateReq(cpo.createdAt),
      updatedAt: toDateReq(cpo.updatedAt),
      project: project ? { id: project.id, code: project.code, name: project.name, siteAddress: project.siteAddress } : null,
      party: partySelect(parties.get(cpo.partyId)),
      createdBy: user(cpo.createdById),
      submittedBy: user(cpo.submittedById),
      approvedBy: user(cpo.approvedById),
      taxable: dec.money(cpo.taxable),
      taxAmount: dec.money(cpo.taxAmount),
      total,
      originalTotal: original,
      retentionPct: Number(dec.pct(cpo.retentionPct)).toFixed(2),
      advanceAmount: dec.money(cpo.advanceAmount),
      advanceRecoveryPct: Number(dec.pct(cpo.advanceRecoveryPct)).toFixed(2),
      lines: [...((cpo.lines ?? []) as DocumentData[])]
        .sort((a, b) => a.lineNo - b.lineNo)
        .map((l) => ({ id: l.id, clientPoId: id, lineNo: l.lineNo, boqRef: str(l.boqRef), description: l.description, itemId: str(l.itemId), allowedItemBrandIds: (l.allowedItemBrandIds ?? []) as string[], allowedBrands: ((l.allowedItemBrandIds ?? []) as string[]).map((x) => names.get(x)?.brand.name ?? "").filter(Boolean), hsnSac: str(l.hsnSac), unit: l.unit, quantity: dec.qty(l.quantity), rate: dec.rate(l.rate), discountPct: Number(dec.pct(l.discountPct)).toFixed(2), gstRate: Number(dec.pct(l.gstRate)).toFixed(2), taxable: dec.money(l.taxable), taxAmount: dec.money(l.taxAmount), total: dec.money(l.total), progress: progress.get(l.id) ?? { ordered: "0", delivered: "0", claimed: "0", certified: "0" }, billable: cmpQty(dec.qty(l.quantity), billed.get(l.id) ?? "0") > 0 ? subQty(dec.qty(l.quantity), billed.get(l.id) ?? "0") : "0" })),
      milestones: [...((cpo.milestones ?? []) as DocumentData[])].sort((a, b) => a.sortOrder - b.sortOrder).map((m) => ({ id: m.id, clientPoId: id, sortOrder: m.sortOrder, name: m.name, percent: m.percent === null || m.percent === undefined ? null : Number(dec.pct(m.percent)).toFixed(2), amount: m.amount === null || m.amount === undefined ? null : dec.money(m.amount), dueDate: toDate(m.dueDate), status: m.status ?? "PENDING" })),
      revisions: revSnap.docs
        .map((d) => d.data())
        .sort((a, b) => b.revision - a.revision)
        .map((r) => ({ id: r.id ?? "", clientPoId: id, revision: r.revision, snapshot: r.snapshot, reason: r.reason, isVariation: r.isVariation === true, createdById: r.createdById, createdAt: toDateReq(r.createdAt), createdBy: { fullName: user(r.createdById)?.fullName ?? "—" } })),
      salesOrders: sos.sort((a, b) => toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime()).map((s) => ({ id: s.id, number: s.number, status: s.status, total: dec.money(s.total), orderDate: toDateReq(s.orderDate) })),
      raBills: ownBills.map((r) => ({ id: r.id, number: r.number as string, raNumber: r.raNumber as number, status: r.status as string, claimedAmount: dec.money(r.claimedAmount), certifiedAmount: dec.money(r.certifiedAmount), netPayable: dec.money(r.netPayable), billDate: toDateReq(r.billDate) })),
    },
    summary: { contract: total, original, variation: original ? subMoney(total, original) : "0.00", certified: certifiedTotal, received, outstanding },
    can: {
      edit: can(actor, "cpo.manage") && (EDITABLE as readonly string[]).includes(cpo.status),
      submit: can(actor, "cpo.manage") && (EDITABLE as readonly string[]).includes(cpo.status),
      approve: cpo.status === "PENDING_APPROVAL" && manage,
      approveBlockedReason: null as string | null,
      amend: isSuperAdmin(actor) && cpo.status === "ACTIVE",
      requestChange: !isSuperAdmin(actor) && manage && cpo.status === "ACTIVE",
      close: isSuperAdmin(actor) && ["ACTIVE", "COMPLETED"].includes(cpo.status),
      cancel: !anyBilled && (cpo.status === "ACTIVE" ? isSuperAdmin(actor) : manage && ["DRAFT", "PENDING_APPROVAL", "REJECTED"].includes(cpo.status)),
      salesOrder: can(actor, "so.manage") && cpo.status === "ACTIVE",
      raBill: can(actor, "rabill.manage") && cpo.status === "ACTIVE",
      milestones: can(actor, "cpo.manage") && cpo.status !== "CANCELLED",
    },
  } as unknown as Awaited<ReturnType<Api["getClientPo"]>>;
};

async function visibleCpos(actor: Actor, projectId?: string) {
  const q = projectId ? col(actor.organizationId, COL.clientPos).where("projectId", "==", projectId) : col(actor.organizationId, COL.clientPos);
  const [snap, visible] = await Promise.all([q.get(), requiredScopeFilter(actor)]);
  return snap.docs.map((d) => ({ ...d.data(), id: d.id }) as D).filter((c) => visible(c.projectId));
}

export const listClientPos: Api["listClientPos"] = async (actor, raw) => {
  requirePermission(actor, "cpo.view");
  const q = listQuerySchema.parse(raw ?? {});
  const [base, parties, projectOf] = await Promise.all([visibleCpos(actor, q.projectId), partiesById(actor.organizationId), projectRefs(actor.organizationId)]);
  const needle = q.q?.toLocaleLowerCase("en-IN");
  const rows = base
    .filter((c) => !q.status || c.status === q.status)
    .filter((c) => !q.partyId || c.partyId === q.partyId)
    .filter((c) => !needle || [c.number, c.clientPoNumber, parties.get(c.partyId)?.name, ...((c.lines ?? []) as DocumentData[]).map((l) => l.description)].some((x) => String(x ?? "").toLocaleLowerCase("en-IN").includes(needle)))
    .sort((a, b) => String(b.poDate).localeCompare(String(a.poDate)) || toDateReq(b.createdAt).getTime() - toDateReq(a.createdAt).getTime());
  const byStatus: Record<string, { count: number; total: string }> = {};
  for (const c of base) {
    const cur = byStatus[c.status] ?? { count: 0, total: "0.00" };
    byStatus[c.status] = { count: cur.count + 1, total: dec.money(enc.money(cur.total) + (c.total ?? 0)) };
  }
  return {
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    rows: paginate(rows, q.page, q.pageSize).map((r) => {
      const p = projectOf(r.projectId);
      return { id: r.id, number: r.number, clientPoNumber: r.clientPoNumber, revision: r.revision ?? 0, status: r.status, poDate: toDateReq(r.poDate).toISOString(), total: dec.money(r.total), party: { id: r.partyId, name: parties.get(r.partyId)?.name ?? r.partyName ?? "—" }, project: { id: r.projectId, code: p?.code ?? r.projectCode ?? "" } };
    }),
    byStatus,
  } as Awaited<ReturnType<Api["listClientPos"]>>;
};

export const clientPoOptions: Api["clientPoOptions"] = async (actor, opts = {}) => {
  if (!can(actor, "cpo.view") && !can(actor, "so.manage") && !can(actor, "rabill.manage")) return [];
  const [rows, parties, projectOf] = await Promise.all([visibleCpos(actor, opts.projectId), partiesById(actor.organizationId), projectRefs(actor.organizationId)]);
  return rows
    .filter((r) => r.status === "ACTIVE")
    .sort((a, b) => String(b.poDate).localeCompare(String(a.poDate)))
    .slice(0, 500)
    .map((r) => ({ id: r.id, label: `${r.number} · ${r.clientPoNumber}`, hint: `${projectOf(r.projectId)?.code ?? ""} · ${parties.get(r.partyId)?.name ?? ""}`, projectId: r.projectId, partyId: r.partyId }));
};

export const clientPoAccess: Api["clientPoAccess"] = async (actor, id) => {
  if (!can(actor, "cpo.view")) return null;
  const r = await loadScoped(actor, id).catch(() => null);
  if (!r) return null;
  return { projectId: r.projectId, label: r.number, canView: true, canUpload: can(actor, "cpo.manage") || can(actor, "cpo.approve"), locked: !["DRAFT", "REJECTED"].includes(r.status) };
};

export { decP };
