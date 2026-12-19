import "server-only";
import type { DocumentData, Transaction } from "firebase-admin/firestore";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { projectsById, usersById } from "@/lib/firebase/masters";
import { dec, enc } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { allocateDocNumber, auditTx, by, claimUnique, col, has, newId, nowTs, paginate, ref, toDate, toDateReq } from "@/lib/firebase/store";
import { addMoney, addQty, cmpMoney, cmpQty, pctOf, qtyTimesRate, subMoney, subQty } from "@/lib/money";
import { can } from "@/lib/permissions/definitions";
import { isSuperAdmin, parseInput, requireAnyPermission, requirePermission, requireSuperAdmin } from "@/modules/commercial/core";
import { assertTransition, bump, partiesById, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { registeredSnapshot, snapshotFrom } from "@/modules/parties/addresses";
import { ADVANCE_TRIGGERS } from "./billing-terms";
import { partySelect } from "./fs-shared";
import { prepareRaPaymentRefresh } from "./ra-settlement.fs";
import type { Api } from "./ra-bill.types";
import { certifySchema, raListQuerySchema, raSchema } from "./ra-bill.shared";
import { RA_CERTIFIED, netRate } from "./shared";
import { certifySoAmounts, cpoLineBilledFs, docs, getD, lineDoc, previousBillsWithOutstandingFs, readSoBills, soStatementFs } from "./so-running-bill.fs";
import { totalPayable } from "./so-running-bill.shared";
import { computeRaSettlement, raSettlementFs, readSettlementDocs } from "./ra-settlement.fs";

/** Running (RA) bills on Firestore — see ra-bill.pg.ts for the rules; documents per BATCH4-CONTRACT.md. */

type D = DocumentData & { id: string };
const OPEN = ["DRAFT", "INTERNAL_REVIEW", "SUBMITTED", "DISPUTED"] as const;
const q3 = (v: unknown) => dec.qty(v ?? 0);
const m2 = (v: unknown) => dec.money(v ?? 0);
const p2 = (v: unknown) => Number(dec.pct(v ?? 0)).toFixed(2);
const r4 = (v: unknown) => dec.rate(v ?? 0);
const isCert = (s: unknown) => (RA_CERTIFIED as readonly string[]).includes(String(s));
const dateOf = (s: unknown) => new Date(`${s}T00:00:00Z`);

async function loadScopedBill(actor: { organizationId: string }, visible: (p: string | null | undefined) => boolean, id: string, tx: Transaction | null = null): Promise<D> {
  const s = await getD(tx, ref(actor.organizationId, COL.raBills, id));
  if (!s.exists || !visible(s.get("projectId"))) throw new NotFoundError("Running bill");
  return { ...s.data()!, id: s.id };
}

// ─────────────────────────── Client-PO (legacy) bills ───────────────────────────

/** Gross → deductions → net for a client-PO bill: retention at the contract %, advance recovery capped at the advance left. */
async function raAmountsFs(tx: Transaction | null, orgId: string, cpo: D, opts: { excludeBillId?: string; gross: string; gst: string; otherDeductions: string }) {
  const bills = docs(await (tx ? tx.get(col(orgId, COL.raBills).where("clientPoId", "==", cpo.id)) : col(orgId, COL.raBills).where("clientPoId", "==", cpo.id).get()));
  const recovered = addMoney("0", ...bills.filter((b) => b.status !== "CANCELLED" && b.id !== opts.excludeBillId).map((b) => m2(b.advanceRecovery)));
  const outstanding = subMoney(m2(cpo.advanceAmount), recovered);
  const retentionPct = p2(cpo.retentionPct);
  const retention = pctOf(opts.gross, retentionPct);
  const byPct = pctOf(opts.gross, p2(cpo.advanceRecoveryPct));
  const advance = cmpMoney(outstanding, "0") <= 0 ? "0.00" : cmpMoney(byPct, outstanding) > 0 ? outstanding : byPct;
  const net = subMoney(subMoney(subMoney(addMoney(opts.gross, opts.gst), retention), advance), opts.otherDeductions);
  if (cmpMoney(net, "0") < 0) throw new ValidationError("Deductions exceed the bill value. Reduce the other deductions.", { otherDeductions: "Too high." });
  return { retentionPct, retention, advance, advanceOutstanding: outstanding, net };
}

async function cpoPrevCertified(tx: Transaction | null, orgId: string, cpoId: string) {
  const bills = docs(await (tx ? tx.get(col(orgId, COL.raBills).where("clientPoId", "==", cpoId)) : col(orgId, COL.raBills).where("clientPoId", "==", cpoId).get()));
  const prev = new Map<string, string>();
  for (const b of bills) if (isCert(b.status)) for (const l of (b.lines ?? []) as DocumentData[]) if (l.clientPoLineId) prev.set(l.clientPoLineId, addQty(prev.get(l.clientPoLineId) ?? "0", q3(l.certifiedQty)));
  return { prev, bills };
}

async function buildCpoLines(tx: Transaction, orgId: string, visible: (p: string | null | undefined) => boolean, data: ReturnType<typeof raSchema.parse>, excludeBillId?: string) {
  const cs = await tx.get(ref(orgId, COL.clientPos, data.clientPoId));
  if (!cs.exists || !visible(cs.get("projectId"))) throw new NotFoundError("Client PO");
  const cpo: D = { ...cs.data()!, id: cs.id };
  if (cpo.status !== "ACTIVE") throw new ValidationError("Running bills can only be raised on an active (approved) client PO.");
  const sos = docs(await tx.get(col(orgId, COL.salesOrders).where("clientPoId", "==", cpo.id)));
  for (const so of sos) {
    const hit = (await readSoBills(tx, orgId, so.id)).find((b) => b.status !== "CANCELLED");
    if (hit) throw new ValidationError(`This contract is billed by sales-order running bills (${so.number}). Generate the next running bill from the sales order.`);
  }
  if (data.periodTo < data.periodFrom) throw new ValidationError("The period ends before it starts.", { periodTo: "Before period start." });
  const billed = await cpoLineBilledFs(tx, orgId, cpo.id, excludeBillId);
  const { prev: prevCert, bills } = await cpoPrevCertified(tx, orgId, cpo.id);
  const map = new Map(((cpo.lines ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
  const seen = new Set<string>();
  const lines = data.lines
    .map((l, i) => {
      const cl = map.get(l.clientPoLineId);
      if (!cl) throw new ValidationError("A line does not belong to this client PO.", { [`lines.${i}.clientPoLineId`]: "Not on this contract." });
      if (seen.has(cl.id)) throw new ValidationError(`Contract line ${cl.lineNo} appears twice.`);
      seen.add(cl.id);
      return { l, cl, i };
    })
    .filter(({ l }) => cmpQty(l.claimedQty, "0") > 0)
    .map(({ l, cl, i }) => {
      const left = subQty(q3(cl.quantity), billed.get(cl.id) ?? "0");
      if (cmpQty(l.claimedQty, left) > 0) throw new ValidationError(`Line ${cl.lineNo} (${cl.description}): claim ${l.claimedQty} exceeds what is left to bill (${cmpQty(left, "0") > 0 ? left : "0"} of ${q3(cl.quantity)} ${cl.unit}).`, { [`lines.${i}.claimedQty`]: `Max ${cmpQty(left, "0") > 0 ? left : "0"}.` });
      const rate = netRate(r4(cl.rate), p2(cl.discountPct));
      return lineDoc({ soLineId: null, clientPoLineId: cl.id, deliveredQty: "0", contractQty: q3(cl.quantity), prevCertifiedQty: prevCert.get(cl.id) ?? "0", rate, gstRate: p2(cl.gstRate), claimedQty: l.claimedQty, claimedAmount: qtyTimesRate(l.claimedQty, rate), measurementRef: l.measurementRef, remarks: l.remarks });
    });
  if (!lines.length) throw new ValidationError("Enter a claimed quantity on at least one line.", { lines: "Nothing claimed." });
  const gross = addMoney("0.00", ...lines.map((l) => m2(l.claimedAmount)));
  const gst = addMoney("0.00", ...lines.map((l) => pctOf(m2(l.claimedAmount), p2(l.gstRate))));
  const amounts = await raAmountsFs(tx, orgId, cpo, { excludeBillId, gross, gst, otherDeductions: data.otherDeductions });
  return { cpo, lines, gross, gst, amounts, bills };
}

/** Contract (client PO) bills: the client's registered address, frozen on the bill; place of supply from the contract. */
async function cpoBillAddresses(orgId: string, cpo: DocumentData) {
  const party = (await partiesById(orgId)).get(cpo.partyId);
  const billTo = party ? registeredSnapshot(party) : null;
  return { billTo, shipTo: null, placeOfSupply: (cpo.placeOfSupply as string | undefined) ?? billTo?.stateCode ?? null };
}

/**
 * Contract (client-PO) bills: what earlier bills of the same contract still owe, carried on the new bill as
 * "previous outstanding" (shown in its total payable, never billed again — payments settle the older bill).
 */
async function cpoOutstanding(tx: Transaction, orgId: string, projectId: string, bills: D[], excludeBillId?: string) {
  const settlement = computeRaSettlement(await readSettlementDocs(tx, orgId, projectId));
  return addMoney("0.00", ...bills.filter((b) => b.status !== "CANCELLED" && b.id !== excludeBillId).map((b) => {
    const st = settlement.bills.get(b.id);
    if (!st) return m2(b.netPayable);
    const left = subMoney(st.due, st.paid);
    return cmpMoney(left, "0") > 0 ? left : "0.00";
  }));
}

export const createRaBill: Api["createRaBill"] = async (actor, input) => {
  requirePermission(actor, "rabill.manage");
  const data = parseInput(raSchema, input);
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const out = await adminDb().runTransaction(async (tx) => {
    const { cpo, lines, gross, gst, amounts, bills } = await buildCpoLines(tx, orgId, visible, data);
    const carried = await cpoOutstanding(tx, orgId, cpo.projectId, bills);
    const raNumber = Math.max((cpo.raSeq ?? 0) as number, ...bills.map((b) => b.raNumber as number), 0) + 1;
    const guard = await claimUnique(tx, orgId, "ra_cpo", `${cpo.id}:${raNumber}`, cpo.id, () => new ConflictError("Another running bill was created for this contract at the same time. Try again."));
    const number = await allocateDocNumber(tx, orgId, "RAB", dateOf(data.billDate));
    const id = newId();
    guard();
    tx.update(ref(orgId, COL.clientPos, cpo.id), { raSeq: raNumber });
    tx.create(ref(orgId, COL.raBills, id), {
      organizationId: orgId, number, raNumber, projectId: cpo.projectId, clientPoId: cpo.id, soId: null, partyId: cpo.partyId,
      previousValue: 0, previousBilled: 0, previousOutstanding: enc.money(carried), receivedToDate: 0, isFinal: false,
      billDate: data.billDate, periodFrom: data.periodFrom, periodTo: data.periodTo, status: "DRAFT", taxMode: cpo.taxMode ?? "INTRA", ...(await cpoBillAddresses(orgId, cpo)),
      claimedAmount: enc.money(gross), certifiedAmount: 0, retentionPct: enc.pct(amounts.retentionPct), retentionAmount: enc.money(amounts.retention), advanceRecovery: enc.money(amounts.advance), otherDeductions: enc.money(data.otherDeductions), shortageCredit: 0, deductionNotes: data.deductionNotes, gstAmount: enc.money(gst), netPayable: enc.money(amounts.net),
      engineerCertifiedById: null, engineerCertifiedAt: null, clientCertRef: null, clientCertDate: null, certifiedById: null, disputeNote: null, statusNote: null, remarks: data.remarks, version: 1, createdById: actor.id, submittedById: null, submittedAt: null,
      lines, createdAt: nowTs(), updatedAt: nowTs(),
    });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "rabill.created", entityType: "ra_bill", entityId: id, projectId: cpo.projectId, summary: `Prepared RA-${raNumber} (${number}) on ${cpo.number}: claimed ₹${gross}` });
    return { id, number };
  });
  return out as unknown as Awaited<ReturnType<Api["createRaBill"]>>;
};

export const updateRaBill: Api["updateRaBill"] = async (actor, id, version, input) => {
  requirePermission(actor, "rabill.manage");
  const data = parseInput(raSchema, input);
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  await adminDb().runTransaction(async (tx) => {
    const before = await loadScopedBill(actor, visible, id, tx);
    if (before.status !== "DRAFT") throw new ValidationError("Only a draft running bill can be edited.");
    if (before.soId) throw new ValidationError("Sales-order running bills are edited with “Refresh bill” on the bill page.");
    if (data.clientPoId !== before.clientPoId) throw new ValidationError("A running bill cannot move to another client PO.");
    const { lines, gross, gst, amounts, cpo, bills } = await buildCpoLines(tx, orgId, visible, data, id);
    const carried = await cpoOutstanding(tx, orgId, cpo.projectId, bills, id);
    assertTransition(before, ["DRAFT"], version, "running bill");
    tx.update(ref(orgId, COL.raBills, id), { previousOutstanding: enc.money(carried), billDate: data.billDate, periodFrom: data.periodFrom, periodTo: data.periodTo, claimedAmount: enc.money(gross), retentionPct: enc.pct(amounts.retentionPct), retentionAmount: enc.money(amounts.retention), advanceRecovery: enc.money(amounts.advance), otherDeductions: enc.money(data.otherDeductions), deductionNotes: data.deductionNotes, gstAmount: enc.money(gst), netPayable: enc.money(amounts.net), remarks: data.remarks, lines, ...bump() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "rabill.updated", entityType: "ra_bill", entityId: id, projectId: before.projectId, summary: `Edited ${before.number}: claimed ₹${gross}` });
  });
};

// ─────────────────────────── Actions ───────────────────────────

export const raBillAction: Api["raBillAction"] = async (actor, id, action, opts) => {
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const need = (cond: unknown, msg: string) => {
    if (!cond) throw new ValidationError(msg, { note: msg });
  };
  const run = (from: readonly string[], patch: (r: D) => Record<string, unknown>, verb: string, after?: (tx: Transaction, r: D, next: D) => Promise<(() => void) | void>) =>
    adminDb().runTransaction(async (tx) => {
      const r = await loadScopedBill(actor, visible, id, tx);
      assertTransition(r, from, opts.version, "running bill");
      const data = patch(r);
      const next = { ...r, ...data } as D;
      const finish = after ? await after(tx, r, next) : undefined;
      tx.update(ref(orgId, COL.raBills, id), { ...data, ...bump() });
      auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `rabill.${action}`, entityType: "ra_bill", entityId: id, projectId: r.projectId, summary: `${verb} ${r.number} (RA-${r.raNumber})${opts.note ? ` – ${opts.note}` : ""}` });
      if (finish) finish();
    });
  switch (action) {
    case "submit_review":
    case "approve":
      requireAnyPermission(actor, ["rabill.manage", "rabill.approve"]);
      return run(action === "approve" ? ["INTERNAL_REVIEW"] : ["DRAFT", "INTERNAL_REVIEW"], () => ({ status: "SUBMITTED", engineerCertifiedById: actor.id, engineerCertifiedAt: nowTs(), submittedById: actor.id, submittedAt: nowTs(), statusNote: null }), "Submitted to client");
    case "return":
      requireAnyPermission(actor, ["rabill.manage", "rabill.approve"]);
      need(opts.note, "Say what needs correcting.");
      return run(["INTERNAL_REVIEW"], () => ({ status: "DRAFT", statusNote: opts.note ?? null }), "Returned for correction");
    case "dispute":
      requireAnyPermission(actor, ["rabill.certify", "rabill.manage"]);
      need(opts.note, "Describe the client's objection.");
      return run(["SUBMITTED"], () => ({ status: "DISPUTED", disputeNote: opts.note ?? null }), "Recorded client dispute on");
    case "resubmit":
      requireAnyPermission(actor, ["rabill.manage", "rabill.approve"]);
      return run(["DISPUTED"], () => ({ status: "SUBMITTED", submittedAt: nowTs() }), "Resubmitted to client");
    case "cancel": {
      const current = await loadScopedBill(actor, visible, id);
      if (current.status !== "DRAFT") requireSuperAdmin(actor, "cancel a running bill that was submitted to the client");
      else requireAnyPermission(actor, ["rabill.manage", "rabill.approve"]);
      need(opts.note, "Give a reason for cancelling.");
      return run([...OPEN, "CLIENT_CERTIFIED"], () => ({ status: "CANCELLED", statusNote: opts.note ?? null }), "Cancelled", (tx, r, next) => prepareRaPaymentRefresh(tx, orgId, r.projectId, actor.id, { bills: new Map([[r.id, next]]) }));
    }
  }
};

export const certifyRaBill: Api["certifyRaBill"] = async (actor, id, version, input) => {
  requireAnyPermission(actor, ["rabill.certify", "rabill.manage"], "You do not have permission to record client certification.");
  const data = parseInput(certifySchema, input);
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  await adminDb().runTransaction(async (tx) => {
    const r = await loadScopedBill(actor, visible, id, tx);
    if (!["SUBMITTED", "DISPUTED"].includes(r.status)) throw new ValidationError("Only a bill submitted to the client can be certified.");
    assertTransition(r, ["SUBMITTED", "DISPUTED"], version, "running bill");
    const byId = new Map(((r.lines ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
    if (data.lines.length !== byId.size) throw new ValidationError("Enter a certified quantity (0 if not certified) for every line.");
    const certified: { lineId: string; certifiedQty: string; amount: string; gstRate: string; term: boolean; advanceTerm: boolean }[] = [];
    for (const [i, c] of data.lines.entries()) {
      const l = byId.get(c.lineId);
      if (!l) throw new ValidationError("A line does not belong to this bill.");
      if (cmpQty(c.certifiedQty, q3(l.claimedQty)) > 0) throw new ValidationError(`Certified quantity cannot exceed the claimed quantity (${q3(l.claimedQty)}).`, { [`lines.${i}.certifiedQty`]: `Max ${q3(l.claimedQty)}.` });
      certified.push({ lineId: l.id, certifiedQty: c.certifiedQty, amount: qtyTimesRate(c.certifiedQty, r4(l.rate)), gstRate: p2(l.gstRate), term: !!l.termKey, advanceTerm: !!l.termKey && ADVANCE_TRIGGERS.includes(l.termTrigger) });
    }
    let gross = addMoney("0.00", ...certified.map((c) => c.amount));
    let gst = addMoney("0.00", ...certified.map((c) => pctOf(c.amount, c.gstRate)));
    let amounts: { retention: string; advance: string; net: string; advanceGst?: string };
    let statement: Record<string, number> = {};
    if (r.soId) {
      const soSnap = await tx.get(ref(orgId, COL.salesOrders, r.soId));
      const so: D = { ...soSnap.data()!, id: soSnap.id };
      const bills = await readSoBills(tx, orgId, r.soId);
      const st = await soStatementFs(tx, orgId, so, bills, id);
      const res = certifySoAmounts({ retentionPct: p2(r.retentionPct), otherDeductions: data.otherDeductions, advanceRecovery: m2(r.advanceRecovery), advanceRecoveryPct: r.advanceRecoveryPct === null || r.advanceRecoveryPct === undefined ? null : p2(r.advanceRecoveryPct), isFinal: !!r.isFinal }, st, m2(so.taxable), certified, data.otherDeductions);
      gross = res.gross;
      gst = res.gst;
      amounts = res.amounts;
      statement = { previousValue: enc.money(res.statement.previousValue), previousBilled: enc.money(res.statement.previousBilled), previousOutstanding: enc.money(res.statement.previousOutstanding), receivedToDate: enc.money(res.statement.receivedToDate) };
    } else {
      const cs = await tx.get(ref(orgId, COL.clientPos, r.clientPoId));
      amounts = await raAmountsFs(tx, orgId, { ...cs.data()!, id: cs.id }, { excludeBillId: id, gross, gst, otherDeductions: data.otherDeductions });
    }
    const lines = ((r.lines ?? []) as DocumentData[]).map((l) => {
      const c = certified.find((x) => x.lineId === l.id)!;
      return { ...l, certifiedQty: enc.qty(c.certifiedQty), certifiedAmount: enc.money(c.amount) };
    });
    const patch = { ...statement, status: "CLIENT_CERTIFIED", certifiedAmount: enc.money(gross), gstAmount: enc.money(gst), retentionAmount: enc.money(amounts.retention), advanceRecovery: enc.money(amounts.advance), advanceRecoveryGst: enc.money(amounts.advanceGst ?? "0"), otherDeductions: enc.money(data.otherDeductions), deductionNotes: data.deductionNotes, netPayable: enc.money(amounts.net), clientCertRef: data.clientCertRef, clientCertDate: data.clientCertDate, certifiedById: actor.id, statusNote: cmpMoney(gross, m2(r.claimedAmount)) < 0 ? `Certified ₹${gross} of ₹${m2(r.claimedAmount)} claimed` : null, lines };
    // The client's advance / unapplied payments now pay this bill automatically (oldest bill first).
    const refresh = await prepareRaPaymentRefresh(tx, orgId, r.projectId, actor.id, { bills: new Map([[id, { ...r, ...patch } as D]]) });
    tx.update(ref(orgId, COL.raBills, id), { ...patch, ...bump() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "rabill.certified", entityType: "ra_bill", entityId: id, projectId: r.projectId, summary: `Client certified ${r.number} (RA-${r.raNumber}): ₹${gross} of ₹${m2(r.claimedAmount)} claimed, ref ${data.clientCertRef}` });
    refresh();
  });
};

// ─────────────────────────── Queries ───────────────────────────

type Refs = { so: Map<string, D>; cpo: Map<string, D> };
async function loadRefs(orgId: string, bills: D[]): Promise<Refs> {
  const soIds = [...new Set(bills.map((b) => b.soId).filter(Boolean) as string[])];
  const cpoIds = [...new Set([...bills.map((b) => b.clientPoId), ...[]].filter(Boolean) as string[])];
  const soSnaps = soIds.length ? await adminDb().getAll(...soIds.map((i) => ref(orgId, COL.salesOrders, i))) : [];
  const so = new Map(soSnaps.filter((s) => s.exists).map((s) => [s.id, { ...s.data()!, id: s.id } as D]));
  // A sales order may link a client PO: load those too.
  for (const s of so.values()) if (s.clientPoId) cpoIds.push(s.clientPoId);
  const uniqCpo = [...new Set(cpoIds)];
  const cpoSnaps = uniqCpo.length ? await adminDb().getAll(...uniqCpo.map((i) => ref(orgId, COL.clientPos, i))) : [];
  return { so, cpo: new Map(cpoSnaps.filter((s) => s.exists).map((s) => [s.id, { ...s.data()!, id: s.id } as D])) };
}

export const getRaBill: Api["getRaBill"] = async (actor, id) => {
  requirePermission(actor, "rabill.view");
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const r = await loadScopedBill(actor, visible, id);
  const [parties, projects, users, refs] = await Promise.all([partiesById(orgId), projectsById(orgId), usersById(orgId), loadRefs(orgId, [r])]);
  const so = r.soId ? refs.so.get(r.soId) : undefined;
  const cpo = r.clientPoId ? refs.cpo.get(r.clientPoId) : undefined;
  const soLines = new Map(((so?.lines ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
  const cpoLines = new Map(((cpo?.lines ?? []) as DocumentData[]).map((l) => [l.id as string, l]));
  const refOf = (l: DocumentData) => {
    // Payment-term instalment: per item sits under its order line; on the total, after all lines.
    if (l.termKey) {
      const it = l.termSoLineId ? soLines.get(l.termSoLineId) : null;
      return { lineNo: (it?.lineNo ?? 10000) as number, boqRef: null, description: (l.termText ?? l.termLabel ?? "Payment term") as string, unit: "lot", hsnSac: (it?.hsnSac ?? null) as string | null, kind: "TERM" };
    }
    const cl = l.clientPoLineId ? cpoLines.get(l.clientPoLineId) : null;
    if (cl) return { lineNo: cl.lineNo as number, boqRef: (cl.boqRef ?? null) as string | null, description: String(cl.description ?? "").split("\n")[0]!.trim(), unit: cl.unit as string, hsnSac: (cl.hsnSac ?? null) as string | null, kind: "CONTRACT" };
    const sl = soLines.get(l.soLineId) ?? {};
    return { lineNo: (sl.lineNo ?? 0) as number, boqRef: null, description: (sl.description ?? "") as string, unit: (sl.unit ?? "") as string, hsnSac: (sl.hsnSac ?? null) as string | null, kind: (sl.kind ?? "MATERIAL") as string };
  };
  const manager = can(actor, "rabill.manage") || can(actor, "rabill.approve");
  const certifier = can(actor, "rabill.certify") || can(actor, "rabill.manage");
  const lines = [...((r.lines ?? []) as DocumentData[])].map((l) => ({ l, ref: refOf(l) })).sort((a, b) => a.ref.lineNo - b.ref.lineNo);
  const previousBills = r.soId ? await previousBillsWithOutstandingFs(orgId, r.soId, r.raNumber) : [];
  const certifiedNow = isCert(r.status);
  const gross = certifiedNow ? m2(r.certifiedAmount) : m2(r.claimedAmount);
  const settlement = await raSettlementFs(orgId, r.projectId);
  const mine = settlement.bills.get(r.id);
  const advanceHeld = addMoney("0", ...[...settlement.receipts.values()].filter((x) => !r.soId || !x.soId || x.soId === r.soId).map((x) => x.free));
  const claimsOutstanding = r.soId ? addMoney("0", ...(await previousBillsWithOutstandingFs(orgId, r.soId, r.raNumber + 1)).map((b) => b.outstanding)) : "0.00";
  const payments = r.status === "CANCELLED" ? null : { paid: mine?.paid ?? "0.00", outstanding: mine ? (cmpMoney(subMoney(mine.due, mine.paid), "0") > 0 ? subMoney(mine.due, mine.paid) : "0.00") : m2(r.netPayable), certified: !!mine, advanceHeld, claimsOutstanding, remainingClaim: cmpMoney(subMoney(claimsOutstanding, advanceHeld), "0") > 0 ? subMoney(claimsOutstanding, advanceHeld) : "0.00" };
  const proj = projects.get(r.projectId);
  const user = (uid: unknown) => (typeof uid === "string" && users.get(uid) ? { id: uid, fullName: users.get(uid)!.fullName } : null);
  const bill = {
    ...r,
    id: r.id,
    number: r.number as string,
    raNumber: r.raNumber as number,
    projectId: r.projectId as string,
    clientPoId: (r.clientPoId ?? null) as string | null,
    soId: (r.soId ?? null) as string | null,
    partyId: r.partyId as string,
    isFinal: !!r.isFinal,
    status: r.status as string,
    version: r.version as number,
    billDate: dateOf(r.billDate),
    periodFrom: dateOf(r.periodFrom),
    periodTo: dateOf(r.periodTo),
    clientCertDate: toDate(r.clientCertDate),
    engineerCertifiedAt: toDate(r.engineerCertifiedAt),
    submittedAt: toDate(r.submittedAt),
    createdAt: toDateReq(r.createdAt),
    updatedAt: toDateReq(r.updatedAt),
    clientCertRef: r.clientCertRef ?? null,
    disputeNote: r.disputeNote ?? null,
    statusNote: r.statusNote ?? null,
    remarks: r.remarks ?? null,
    deductionNotes: r.deductionNotes ?? null,
    project: { id: r.projectId, code: proj?.code ?? "", name: proj?.name ?? "" },
    party: (() => { const p = partySelect(parties.get(r.partyId)); return { id: p.id, code: p.code, name: p.name, gstin: p.gstin, stateCode: p.stateCode, address: p.address, city: p.city, phone: p.phone, email: p.email, whatsappNumber: p.whatsappNumber }; })(),
    /** Frozen on the bill (older bills have none: the PDF then uses the client's registered address). */
    billTo: snapshotFrom(r.billTo),
    shipTo: snapshotFrom(r.shipTo),
    placeOfSupply: (r.placeOfSupply ?? null) as string | null,
    clientPo: cpo ? { id: cpo.id, number: cpo.number, clientPoNumber: cpo.clientPoNumber, retentionPct: p2(cpo.retentionPct), advanceAmount: m2(cpo.advanceAmount), advanceRecoveryPct: p2(cpo.advanceRecoveryPct) } : null,
    salesOrder: so ? { id: so.id, number: so.number, total: m2(so.total), clientPo: so.clientPoId && refs.cpo.get(so.clientPoId) ? { id: so.clientPoId, number: refs.cpo.get(so.clientPoId)!.number, clientPoNumber: refs.cpo.get(so.clientPoId)!.clientPoNumber } : null } : null,
    createdBy: user(r.createdById) ?? { id: r.createdById, fullName: "—" },
    engineerCertifiedBy: user(r.engineerCertifiedById) ? { fullName: user(r.engineerCertifiedById)!.fullName } : null,
    certifiedBy: user(r.certifiedById) ? { fullName: user(r.certifiedById)!.fullName } : null,
    claimedAmount: m2(r.claimedAmount),
    certifiedAmount: m2(r.certifiedAmount),
    retentionPct: p2(r.retentionPct),
    retentionAmount: m2(r.retentionAmount),
    advanceRecovery: m2(r.advanceRecovery),
    /** GST taken off with the advance recovered (advance billed with GST on an earlier bill). */
    advanceRecoveryGst: m2(r.advanceRecoveryGst),
    billingMethod: (r.billingMethod === "TERMS" ? "TERMS" : "DELIVERY") as "DELIVERY" | "TERMS",
    advanceRecoveryPct: r.advanceRecoveryPct === null || r.advanceRecoveryPct === undefined ? null : p2(r.advanceRecoveryPct),
    otherDeductions: m2(r.otherDeductions),
    shortageCredit: m2(r.shortageCredit),
    previousValue: m2(r.previousValue),
    previousBilled: m2(r.previousBilled),
    previousOutstanding: m2(r.previousOutstanding),
    receivedToDate: m2(r.receivedToDate),
    gstAmount: m2(r.gstAmount),
    netPayable: m2(r.netPayable),
    gross,
    basis: r.soId ? ("SO" as const) : ("CPO" as const),
    statement: { previousValue: m2(r.previousValue), currentValue: gross, cumulativeValue: addMoney(m2(r.previousValue), gross), previousBilled: m2(r.previousBilled), currentBilling: m2(r.netPayable), previousOutstanding: m2(r.previousOutstanding), receivedToDate: m2(r.receivedToDate), totalPayable: totalPayable(m2(r.previousOutstanding), m2(r.netPayable), m2(r.shortageCredit)) },
    previousBills,
    certified: certifiedNow,
    lines: lines.map(({ l, ref: rf }) => ({ ...l, id: l.id as string, ref: rf, termPct: (l.termPct ?? null) as string | null, termBase: l.termBase === undefined || l.termBase === null ? null : m2(l.termBase), deliveredQty: q3(l.deliveredQty), contractQty: q3(l.contractQty), prevCertifiedQty: q3(l.prevCertifiedQty), rate: r4(l.rate), gstRate: p2(l.gstRate), claimedQty: q3(l.claimedQty), claimedAmount: m2(l.claimedAmount), certifiedQty: l.certifiedQty === null || l.certifiedQty === undefined ? null : q3(l.certifiedQty), certifiedAmount: l.certifiedAmount === null || l.certifiedAmount === undefined ? null : m2(l.certifiedAmount), cumulativeQty: addQty(q3(l.prevCertifiedQty), l.certifiedQty === null || l.certifiedQty === undefined ? q3(l.claimedQty) : q3(l.certifiedQty)) })),
  };
  const out = {
    payments,
    bill,
    can: {
      edit: can(actor, "rabill.manage") && r.status === "DRAFT" && !r.soId,
      refresh: can(actor, "rabill.manage") && r.status === "DRAFT" && !!r.soId,
      submitReview: can(actor, "rabill.manage") && r.status === "DRAFT",
      approve: manager && r.status === "INTERNAL_REVIEW",
      approveBlockedReason: null as string | null,
      returnForCorrection: manager && r.status === "INTERNAL_REVIEW",
      certify: certifier && ["SUBMITTED", "DISPUTED"].includes(r.status),
      dispute: certifier && r.status === "SUBMITTED",
      resubmit: manager && r.status === "DISPUTED",
      cancel: r.status === "DRAFT" ? manager : isSuperAdmin(actor) && ([...OPEN, "CLIENT_CERTIFIED"] as string[]).includes(r.status),
      requestChange: !isSuperAdmin(actor) && manager && certifiedNow,
      accept: certifier && ["SUBMITTED", "DISPUTED"].includes(r.status),
    },
  };
  return out as unknown as Awaited<ReturnType<Api["getRaBill"]>>;
};

export const legacyClientPoBilling: Api["legacyClientPoBilling"] = async (actor, projectId) => {
  if (!can(actor, "rabill.manage")) return [];
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const bills = docs(await col(orgId, COL.raBills).where("clientPoId", "!=", null).get()).filter((b) => b.status !== "CANCELLED" && (!projectId || b.projectId === projectId));
  const cpoIds = [...new Set(bills.map((b) => b.clientPoId as string))];
  if (!cpoIds.length) return [];
  const [snaps, parties, projects] = await Promise.all([adminDb().getAll(...cpoIds.map((i) => ref(orgId, COL.clientPos, i))), partiesById(orgId), projectsById(orgId)]);
  return snaps
    .filter((s) => s.exists && s.get("status") === "ACTIVE" && visible(s.get("projectId")))
    .sort((a, b) => String(b.get("poDate")).localeCompare(String(a.get("poDate"))))
    .slice(0, 200)
    .map((s) => ({ id: s.id, label: `${s.get("number")} · ${s.get("clientPoNumber")}`, hint: `${projects.get(s.get("projectId"))?.code ?? ""} · ${parties.get(s.get("partyId"))?.name ?? ""} · continue the client PO's running bills` }));
};

export const raPrefill: Api["raPrefill"] = async (actor, clientPoId) => {
  requirePermission(actor, "rabill.manage");
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const s = await ref(orgId, COL.clientPos, clientPoId).get();
  if (!s.exists || !visible(s.get("projectId"))) throw new NotFoundError("Client PO");
  const cpo: D = { ...s.data()!, id: s.id };
  if (cpo.status !== "ACTIVE") throw new ValidationError("Running bills can only be raised on an active (approved) client PO.");
  const [billed, { prev, bills }, parties, projects] = await Promise.all([cpoLineBilledFs(null, orgId, cpo.id), cpoPrevCertified(null, orgId, cpo.id), partiesById(orgId), projectsById(orgId)]);
  const live = bills.filter((b) => b.status !== "CANCELLED").sort((a, b) => b.raNumber - a.raNumber);
  const last = live[0];
  const proj = projects.get(cpo.projectId);
  return {
    clientPo: { id: cpo.id, number: cpo.number as string, clientPoNumber: cpo.clientPoNumber as string, project: { code: proj?.code ?? "", name: proj?.name ?? "" }, party: parties.get(cpo.partyId)?.name ?? "", retentionPct: p2(cpo.retentionPct), advanceAmount: m2(cpo.advanceAmount), advanceRecoveryPct: p2(cpo.advanceRecoveryPct) },
    nextRa: ((last?.raNumber ?? 0) as number) + 1,
    pendingBills: bills.filter((b) => (OPEN as readonly string[]).includes(b.status)).length,
    periodFrom: last ? new Date(dateOf(last.periodTo).getTime() + 86400000).toISOString().slice(0, 10) : ((cpo.startDate ?? cpo.poDate) as string),
    lines: [...((cpo.lines ?? []) as DocumentData[])].sort((a, b) => a.lineNo - b.lineNo).map((l) => {
      const used = billed.get(l.id) ?? "0";
      const left = subQty(q3(l.quantity), used);
      return { clientPoLineId: l.id as string, lineNo: l.lineNo as number, boqRef: (l.boqRef ?? null) as string | null, description: String(l.description ?? "").split("\n")[0]!.trim(), unit: l.unit as string, contractQty: q3(l.quantity), prevCertifiedQty: prev.get(l.id) ?? "0", billedQty: used, leftQty: cmpQty(left, "0") > 0 ? left : "0", rate: netRate(r4(l.rate), p2(l.discountPct)), gstRate: p2(l.gstRate) };
    }),
  } as unknown as Awaited<ReturnType<Api["raPrefill"]>>;
};

export const listRaBills: Api["listRaBills"] = async (actor, raw) => {
  requirePermission(actor, "rabill.view");
  const q = raListQuerySchema.parse(raw ?? {});
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const query = q.projectId ? col(orgId, COL.raBills).where("projectId", "==", q.projectId) : col(orgId, COL.raBills);
  const base = docs(await query.get()).filter((b) => visible(b.projectId));
  const [parties, projects, refs] = await Promise.all([partiesById(orgId), projectsById(orgId), loadRefs(orgId, base)]);
  const matches = (b: D) => {
    if (q.status && b.status !== q.status) return false;
    if (q.clientPoId && b.clientPoId !== q.clientPoId) return false;
    if (!q.q) return true;
    const cpo = b.clientPoId ? refs.cpo.get(b.clientPoId) : undefined;
    const so = b.soId ? refs.so.get(b.soId) : undefined;
    return has(b.number, q.q) || has(parties.get(b.partyId)?.name, q.q) || has(cpo?.clientPoNumber, q.q) || has(so?.number, q.q);
  };
  const rows = base.filter(matches).sort(by<D>((b) => dateOf(b.billDate), "desc", (b) => b.id));
  const byStatus: Record<string, { count: number; claimed: string; certified: string }> = {};
  for (const b of base) {
    const e = (byStatus[b.status] ??= { count: 0, claimed: "0.00", certified: "0.00" });
    e.count += 1;
    e.claimed = addMoney(e.claimed, m2(b.claimedAmount));
    e.certified = addMoney(e.certified, m2(b.certifiedAmount));
  }
  return {
    total: rows.length,
    page: q.page,
    pageSize: q.pageSize,
    rows: paginate(rows, q.page, q.pageSize).map((r) => {
      const p = projects.get(r.projectId);
      const cpo = r.clientPoId ? refs.cpo.get(r.clientPoId) : undefined;
      const so = r.soId ? refs.so.get(r.soId) : undefined;
      const clientPo = cpo ? { id: cpo.id, number: cpo.number as string } : null;
      const salesOrder = so ? { id: so.id, number: so.number as string } : null;
      return { id: r.id, number: r.number as string, raNumber: r.raNumber as number, status: r.status as string, billDate: dateOf(r.billDate).toISOString(), claimed: m2(r.claimedAmount), certified: m2(r.certifiedAmount), net: m2(r.netPayable), party: { id: r.partyId as string, name: parties.get(r.partyId)?.name ?? "—" }, project: { id: r.projectId as string, code: p?.code ?? "" }, clientPo, salesOrder, contract: clientPo ? { id: clientPo.id, number: clientPo.number, href: `/client-pos/${clientPo.id}` } : salesOrder ? { id: salesOrder.id, number: salesOrder.number, href: `/sales-orders/${salesOrder.id}` } : null };
    }),
    byStatus,
  } as unknown as Awaited<ReturnType<Api["listRaBills"]>>;
};

export const raBillAccess: Api["raBillAccess"] = async (actor, id) => {
  if (!can(actor, "rabill.view")) return null;
  const visible = await requiredScopeFilter(actor);
  const s = await ref(actor.organizationId, COL.raBills, id).get();
  if (!s.exists || !visible(s.get("projectId"))) return null;
  return { projectId: s.get("projectId"), label: `${s.get("number")} (RA-${s.get("raNumber")})`, canView: true, canUpload: can(actor, "rabill.manage") || can(actor, "rabill.certify"), locked: !(OPEN as readonly string[]).includes(s.get("status")) };
};
