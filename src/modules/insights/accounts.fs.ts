import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { NotFoundError } from "@/lib/errors";
import { COL, type CollectionName } from "@/lib/firebase/paths";
import { col, toDate, toDateReq } from "@/lib/firebase/store";
import { partiesById, assertProjectVisibleFs, scopeFilter, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { projectsById, projectVisible } from "@/lib/firebase/masters";
import { dec } from "@/lib/firebase/numbers";
import { addMoney, cmpMoney, percent, qtyTimesRate, subMoney } from "@/lib/money";
import { can, type Actor } from "@/lib/permissions/definitions";
import { requirePermission } from "@/modules/commercial/core";
import { clientAccount, type ClientAccount } from "@/modules/sales/client-account";
import { computeRaSettlement, readSettlementDocs } from "@/modules/sales/ra-settlement.fs";
import { tallySummary } from "@/modules/sales/invoice-record";
import { raBilledTaxable, soIdsWithAdvanceBill } from "@/modules/sales/ra-billed";
import { getMrp } from "@/modules/planning/service";
import type { LedgerEntry } from "./accounts";
import { sumFinancials, type ProjectFinancials } from "./finance-core";
import type { FinancialSummary, ProjectTxn, SupplierSide } from "./project-accounts";

/**
 * Firestore version of the project accounts / ledgers / financial position (Batch 4). Operational, not a
 * general ledger. Everything is calculated on read from the documents of the billing / payables / stock
 * collections (decimal strings via lib/money — never floats); nothing here writes.
 */

type D = DocumentData & { id: string };
const m2 = (v: unknown) => dec.money(v ?? 0);
const max0 = (v: string) => (cmpMoney(v, "0") > 0 ? v : "0.00");
const ZERO = "0.00";
const withId = (s: FirebaseFirestore.DocumentSnapshot): D => ({ ...s.data()!, id: s.id });
export const SO_ACTIVE = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"];
const RA_CERTIFIED = ["CLIENT_CERTIFIED", "INVOICED", "PARTIALLY_PAID", "PAID"];
const PO_COMMITTED = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"];
const BILL_APPROVED = ["APPROVED", "PARTIALLY_PAID", "PAID"];

/** Documents of a collection whose `field` is one of `ids` (Firestore `in` is capped at 30 values). */
export async function docsIn(orgId: string, name: CollectionName, field: string, ids: string[]): Promise<D[]> {
  const out: D[] = [];
  const uniq = [...new Set(ids)];
  for (let i = 0; i < uniq.length; i += 30) out.push(...(await col(orgId, name).where(field, "in", uniq.slice(i, i + 30)).get()).docs.map(withId));
  return out;
}

// ─────────────────────────── Material cost (stock ledger) ───────────────────────────

/**
 * Material that reached the project, valued: site receipts at their purchase cost, issues / client deliveries from
 * stock at the organisation's average purchase cost, net of returns (Phase 8 definition). One pass over the ledger.
 */
export async function materialCostByProject(orgId: string, projectIds: string[]): Promise<Map<string, string>> {
  const out = new Map(projectIds.map((p) => [p, ZERO]));
  if (!projectIds.length) return out;
  const [atSite, offsite, receipts] = await Promise.all([docsIn(orgId, COL.stockMovements, "locationProjectId", projectIds), docsIn(orgId, COL.stockMovements, "projectId", projectIds), col(orgId, COL.stockMovements).where("type", "==", "RECEIPT").get()]);
  // Organisation average receipt cost per item–brand (rate ×10⁴ per qty unit).
  const avg = new Map<string, { qty: bigint; value: bigint }>();
  for (const r of receipts.docs) {
    if (r.get("unitCost") == null) continue;
    const a = avg.get(r.get("itemBrandId")) ?? { qty: BigInt(0), value: BigInt(0) };
    a.qty += BigInt(r.get("quantity") ?? 0);
    a.value += BigInt(r.get("quantity") ?? 0) * BigInt(r.get("unitCost"));
    avg.set(r.get("itemBrandId"), a);
  }
  const avgRate = (ib: string) => {
    const a = avg.get(ib);
    return a && a.qty > BigInt(0) ? dec.rate(Number((a.value * BigInt(2) + a.qty) / (a.qty * BigInt(2)))) : "0";
  };
  const seen = new Set<string>();
  for (const m of [...atSite, ...offsite]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const eff = (m.effectiveType ?? m.type) as string;
    const sign = m.type === "REVERSAL" ? -1 : 1;
    let pid: string | null = null;
    let flow = 0;
    if (m.locationType === "SITE" && m.locationProjectId) {
      pid = m.locationProjectId;
      flow = eff === "RECEIPT" || eff === "TRANSFER_IN" ? 1 : eff === "TRANSFER_OUT" || eff === "RETURN_TO_SUPPLIER" ? -1 : 0;
    } else if (m.locationType !== "SITE" && m.projectId && eff === "CLIENT_DELIVERY") {
      pid = m.projectId;
      flow = 1;
    }
    if (!pid || !flow || !out.has(pid)) continue;
    const rate = eff === "RECEIPT" && m.unitCost != null ? dec.rate(m.unitCost) : avgRate(m.itemBrandId);
    const v = qtyTimesRate(dec.qty(m.quantity ?? 0), rate);
    out.set(pid, sign * flow > 0 ? addMoney(out.get(pid)!, v) : subMoney(out.get(pid)!, v));
  }
  return out;
}

// ─────────────────────────── Project financials ───────────────────────────

export function emptyFin(): ProjectFinancials {
  return { contractValue: ZERO, billed: ZERO, billedTaxable: ZERO, certified: ZERO, received: ZERO, receivable: ZERO, committed: ZERO, receivedValue: ZERO, supplierBilled: ZERO, supplierBilledTaxable: ZERO, paid: ZERO, payable: ZERO, materialCost: ZERO, margin: ZERO, marginPct: null };
}

export async function projectFinancialsFs(orgId: string, projectIds: string[]): Promise<Map<string, ProjectFinancials>> {
  const out = new Map<string, ProjectFinancials>(projectIds.map((id) => [id, emptyFin()]));
  if (!projectIds.length) return out;
  const [sos, cpos, ras, pays, pos, bills, grns, cost] = await Promise.all([
    docsIn(orgId, COL.salesOrders, "projectId", projectIds),
    docsIn(orgId, COL.clientPos, "projectId", projectIds),
    docsIn(orgId, COL.raBills, "projectId", projectIds),
    docsIn(orgId, COL.payments, "projectId", projectIds),
    docsIn(orgId, COL.purchaseOrders, "projectId", projectIds),
    docsIn(orgId, COL.supplierBills, "projectId", projectIds),
    docsIn(orgId, COL.grns, "projectId", projectIds),
    materialCostByProject(orgId, projectIds),
  ]);
  const f = (id: string | null) => (id ? out.get(id) : undefined);
  const activeSoCpos = new Set(sos.filter((s) => SO_ACTIVE.includes(s.status) && s.clientPoId).map((s) => s.clientPoId as string));
  for (const c of cpos) if (["ACTIVE", "COMPLETED", "CLOSED"].includes(c.status) && !activeSoCpos.has(c.id)) { const x = f(c.projectId); if (x) x.contractValue = addMoney(x.contractValue, m2(c.total)); }
  for (const s of sos) if (SO_ACTIVE.includes(s.status)) { const x = f(s.projectId); if (x) x.contractValue = addMoney(x.contractValue, m2(s.total)); }
  // A billed advance counts once: on the advance bill, not again inside later bills' recovered value.
  const advSos = soIdsWithAdvanceBill(ras);
  for (const r of ras) {
    const x = f(r.projectId);
    if (!x || !RA_CERTIFIED.includes(r.status)) continue;
    const taxable = raBilledTaxable(r, advSos);
    x.billed = addMoney(x.billed, taxable, m2(r.gstAmount));
    x.billedTaxable = addMoney(x.billedTaxable, taxable);
    x.certified = addMoney(x.certified, taxable);
  }
  for (const p of pays) {
    const x = f(p.projectId);
    if (!x || p.status !== "POSTED") continue;
    if (p.direction === "IN" && !p.refundOfId) x.received = addMoney(x.received, m2(p.amount), m2(p.tdsAmount));
    else if (p.direction === "OUT" && p.refundOfId) x.received = subMoney(x.received, m2(p.amount));
    else if (p.direction === "OUT") x.paid = addMoney(x.paid, m2(p.amount));
  }
  // One settlement read set per project: run in bounded parallel batches (was strictly sequential — N × round-trip latency on real Firestore).
  for (let i = 0; i < projectIds.length; i += 8) {
    const batch = projectIds.slice(i, i + 8);
    const settled = await Promise.all(batch.map(async (id) => computeRaSettlement(await readSettlementDocs(null, orgId, id))));
    batch.forEach((id, k) => { f(id)!.receivable = addMoney(ZERO, ...[...settled[k]!.bills.values()].map((b) => max0(subMoney(b.due, b.paid)))); });
  }
  const poById = new Map(pos.map((p) => [p.id, p]));
  for (const p of pos) if (PO_COMMITTED.includes(p.status)) { const x = f(p.projectId); if (x) x.committed = addMoney(x.committed, m2(p.total)); }
  for (const b of bills) {
    const x = f(b.projectId);
    if (!x || !BILL_APPROVED.includes(b.status)) continue;
    x.supplierBilled = addMoney(x.supplierBilled, m2(b.total));
    x.supplierBilledTaxable = addMoney(x.supplierBilledTaxable, m2(b.taxable));
    x.payable = addMoney(x.payable, max0(subMoney(m2(b.netPayable), addMoney(m2(b.paidAmount), m2(b.adjustedAmount)))));
  }
  for (const g of grns) {
    const x = f(g.projectId);
    if (!x || g.status !== "POSTED" || !g.poId) continue;
    const po = poById.get(g.poId);
    for (const l of (g.lines ?? []) as DocumentData[]) {
      const pl = ((po?.lines ?? []) as DocumentData[]).find((z) => z.id === l.poLineId);
      const rate = l.unitCost != null ? dec.rate(l.unitCost) : pl ? dec.rate(pl.rate ?? 0) : "0";
      x.receivedValue = addMoney(x.receivedValue, qtyTimesRate(dec.qty(l.acceptedQty ?? 0), rate));
    }
  }
  for (const [id, x] of out) {
    x.materialCost = cost.get(id) ?? ZERO;
    x.margin = subMoney(x.billedTaxable, x.materialCost);
    x.marginPct = cmpMoney(x.billedTaxable, ZERO) > 0 ? percent(x.margin, x.billedTaxable) : null;
  }
  return out;
}

export async function projectAccountsSummary(actor: Actor, opts: { includeArchived?: boolean } = {}) {
  requirePermission(actor, "accounts.view");
  const all = [...(await projectsById(actor.organizationId)).values()].filter((p) => projectVisible(actor, p) && (opts.includeArchived || !p.archivedAt)).sort((a, b) => a.name.localeCompare(b.name));
  const fin = await projectFinancialsFs(actor.organizationId, all.map((p) => p.id));
  const rows = all.map((p) => ({ project: { id: p.id, code: p.code, name: p.name, status: p.status }, ...(fin.get(p.id) as ProjectFinancials) }));
  return { rows, totals: sumFinancials(rows) };
}

// ─────────────────────────── Party ledger ───────────────────────────

export async function partyLedgerFs(actor: Actor, q: { partyId: string; projectId?: string }) {
  requirePermission(actor, "accounts.view");
  const orgId = actor.organizationId;
  const party = (await partiesById(orgId)).get(q.partyId);
  if (!party) throw new NotFoundError("Party");
  const [anyScope, reqScope] = await Promise.all([scopeFilter(actor), requiredScopeFilter(actor)]);
  const projects = await projectsById(orgId);
  const code = (id: string | null) => (id ? (projects.get(id)?.code ?? null) : null);
  const keep = (projectId: string | null, required: boolean) => (!q.projectId || projectId === q.projectId) && (required ? reqScope(projectId) : anyScope(projectId));
  const byParty = async (name: CollectionName) => (await col(orgId, name).where("partyId", "==", q.partyId).get()).docs.map(withId);
  const [bills, ras, pays, notes] = await Promise.all([byParty(COL.supplierBills), byParty(COL.raBills), byParty(COL.payments), byParty(COL.adjustmentNotes)]);
  type Raw = Omit<LedgerEntry, "balance"> & { sort: string };
  const rows: Raw[] = [];
  const iso = (v: unknown) => toDateReq(v).toISOString();
  for (const b of bills.filter((b) => BILL_APPROVED.includes(b.status) && keep(b.projectId, false)))
    rows.push({ key: `sb-${b.id}`, sort: `${iso(b.invoiceDate)}-1`, date: iso(b.invoiceDate), type: "Supplier bill", number: b.number, href: `/supplier-bills/${b.id}`, project: code(b.projectId), description: `Invoice ${b.supplierInvoiceNo}${cmpMoney(m2(b.tdsAmount), ZERO) > 0 ? ` (net of TDS ${m2(b.tdsAmount)})` : ""}`, debit: ZERO, credit: m2(b.netPayable) });
  for (const r of ras.filter((r) => RA_CERTIFIED.includes(r.status) && keep(r.projectId, true)))
    rows.push({ key: `rab-${r.id}`, sort: `${iso(r.billDate)}-1`, date: iso(r.billDate), type: "Running bill", number: r.number, href: `/running-bills/${r.id}`, project: code(r.projectId), description: `RA-${r.raNumber} certified by the client`, debit: m2(r.netPayable), credit: ZERO });
  for (const p of pays.filter((p) => p.status === "POSTED" && keep(p.projectId, false))) {
    const total = addMoney(m2(p.amount), m2(p.tdsAmount));
    rows.push({ key: `pay-${p.id}`, sort: `${iso(p.paymentDate)}-2`, date: iso(p.paymentDate), type: p.direction === "OUT" ? "Payment" : "Receipt", number: p.number, href: `/payments/${p.id}`, project: code(p.projectId), description: `${String(p.mode ?? "").replace(/_/g, " ").toLowerCase()}${p.reference ? ` · ${p.reference}` : ""}${cmpMoney(m2(p.tdsAmount), ZERO) > 0 ? ` (incl. TDS ${m2(p.tdsAmount)})` : ""}`, debit: p.direction === "OUT" ? total : ZERO, credit: p.direction === "IN" ? total : ZERO });
  }
  // Supplier notes reduce what we owe (debit); recorded client credit notes (Tally) reduce what the client owes (credit).
  for (const n of notes.filter((n) => n.status === "APPROVED" && keep(n.projectId, false))) {
    const supplierSide = n.partyRole === "SUPPLIER";
    const isDebit = supplierSide || n.noteType === "DEBIT";
    rows.push({ key: `note-${n.id}`, sort: `${iso(n.noteDate)}-3`, date: iso(n.noteDate), type: `${n.noteType === "CREDIT" ? "Credit" : "Debit"} note`, number: n.number, href: `/notes/${n.id}`, project: code(n.projectId), description: n.reason ?? "", debit: isDebit ? m2(n.total) : ZERO, credit: isDebit ? ZERO : m2(n.total) });
  }
  rows.sort((a, b) => a.sort.localeCompare(b.sort) || a.number.localeCompare(b.number));
  let bal = ZERO;
  let totalDebit = ZERO;
  let totalCredit = ZERO;
  const entries: LedgerEntry[] = rows.map((r) => {
    bal = subMoney(addMoney(bal, r.debit), r.credit);
    totalDebit = addMoney(totalDebit, r.debit);
    totalCredit = addMoney(totalCredit, r.credit);
    return { key: r.key, date: r.date, type: r.type, number: r.number, href: r.href, project: r.project, description: r.description, debit: r.debit, credit: r.credit, balance: bal };
  });
  return { party: { id: party.id, code: party.code, name: party.name, gstin: party.gstin, isClient: party.isClient, isSupplier: party.isSupplier }, entries, totalDebit, totalCredit, closing: bal };
}

// ─────────────────────────── Project accounts dashboard ───────────────────────────

/** Purchase-order position (same formulas as procurement `poFinancial`, over Firestore documents). */
export function poFinancialFromDocs(po: D, bills: D[], payments: D[]) {
  if (["CANCELLED", "DRAFT", "PENDING_APPROVAL", "REJECTED"].includes(po.status)) return null;
  const lines = (po.lines ?? []) as DocumentData[];
  const share = (l: DocumentData, qty: bigint) => {
    const ordered = BigInt(l.quantity ?? 0);
    if (ordered <= BigInt(0)) return ZERO;
    const u = qty > ordered ? ordered : qty < BigInt(0) ? BigInt(0) : qty;
    return dec.money(Number((BigInt(l.total ?? 0) * u * BigInt(2) + ordered) / (ordered * BigInt(2))));
  };
  const receivedValue = addMoney(ZERO, ...lines.map((l) => share(l, BigInt(l.acceptedQty ?? 0))));
  const pendingValue = addMoney(ZERO, ...lines.map((l) => share(l, BigInt(l.quantity ?? 0) - BigInt(l.acceptedQty ?? 0))));
  const finalBills = bills.filter((b) => BILL_APPROVED.includes(b.status));
  const billed = addMoney(ZERO, ...finalBills.map((b) => m2(b.total)));
  const billPaid = addMoney(ZERO, ...finalBills.map((b) => m2(b.paidAmount)));
  const billAdjusted = addMoney(ZERO, ...finalBills.map((b) => m2(b.adjustedAmount)));
  const outstanding = addMoney(ZERO, ...finalBills.map((b) => max0(subMoney(m2(b.netPayable), addMoney(m2(b.paidAmount), m2(b.adjustedAmount))))));
  const advance = addMoney(ZERO, ...payments.map((p) => max0(subMoney(m2(p.amount), m2(p.allocatedAmount)))));
  return {
    poValue: m2(po.total),
    receivedValue,
    pendingValue,
    billed,
    paid: addMoney(billPaid, advance),
    advance,
    outstanding,
    unbilledCommitment: max0(subMoney(m2(po.total), billed)),
    remainingPayment: max0(subMoney(subMoney(subMoney(m2(po.total), billPaid), billAdjusted), advance)),
    heldBills: bills.filter((b) => b.status === "PENDING_APPROVAL").length,
  };
}

/** `estimate: false` skips the remaining-cost estimate (a full material-planning run) — used by the company overview. */
export async function projectAccountsDashboardFs(actor: Actor, projectId: string, opts: { estimate?: boolean } = {}) {
  requirePermission(actor, "accounts.view");
  await assertProjectVisibleFs(actor, projectId);
  const orgId = actor.organizationId;
  const client: ClientAccount | null = await clientAccount(actor, { projectId }).catch(() => null);
  const [reqs, bills, pays, projPos, generalPos, sos, ras, costMap, tally] = await Promise.all([
    col(orgId, COL.requirements).where("projectId", "==", projectId).get(),
    col(orgId, COL.supplierBills).where("projectId", "==", projectId).get(),
    col(orgId, COL.payments).where("projectId", "==", projectId).where("direction", "==", "OUT").get(),
    col(orgId, COL.purchaseOrders).where("projectId", "==", projectId).get(),
    col(orgId, COL.purchaseOrders).where("projectId", "==", null).get(),
    col(orgId, COL.salesOrders).where("projectId", "==", projectId).get(),
    col(orgId, COL.raBills).where("projectId", "==", projectId).get(),
    materialCostByProject(orgId, [projectId]),
    tallySummary(orgId, { projectId }),
  ]);
  const reqIds = new Set(reqs.docs.map((r) => r.id));
  // PO value: this project's committed POs + lines of combined / general POs allocated to its requirements. Warehouse / office POs never count.
  let poValue = addMoney(ZERO, ...projPos.docs.filter((p) => p.get("purpose") !== "WAREHOUSE" && p.get("purpose") !== "OFFICE" && PO_COMMITTED.includes(p.get("status"))).map((p) => m2(p.get("total"))));
  for (const p of generalPos.docs) if (PO_COMMITTED.includes(p.get("status"))) for (const l of (p.get("lines") ?? []) as DocumentData[]) if (l.requirementId && reqIds.has(l.requirementId)) poValue = addMoney(poValue, m2(l.total));
  const approved = bills.docs.map(withId).filter((b) => BILL_APPROVED.includes(b.status));
  const supplierPays = pays.docs.map(withId).filter((p) => p.status === "POSTED" && !p.refundOfId);
  const supplier: SupplierSide = {
    poValue,
    supplierBills: addMoney(ZERO, ...approved.map((b) => m2(b.total))),
    paymentsMade: addMoney(ZERO, ...supplierPays.map((p) => m2(p.amount))),
    advances: addMoney(ZERO, ...supplierPays.map((p) => max0(subMoney(m2(p.amount), m2(p.allocatedAmount))))),
    outstanding: max0(subMoney(subMoney(addMoney(ZERO, ...approved.map((b) => m2(b.netPayable))), addMoney(ZERO, ...approved.map((b) => m2(b.paidAmount)))), addMoney(ZERO, ...approved.map((b) => m2(b.adjustedAmount))))),
  };
  let estRemaining = ZERO;
  let unpricedLines = 0;
  if (opts.estimate !== false && can(actor, "mrp.view")) {
    const plan = await getMrp(actor, { projectId, view: "open" });
    for (const r of plan.rows) {
      const left = Number(r.requiredQty) - Number(r.issuedQty);
      if (left <= 0) continue;
      if (!r.lastPurchaseRate) { unpricedLines++; continue; }
      estRemaining = addMoney(estRemaining, qtyTimesRate(String(Math.round(left * 1000) / 1000), r.lastPurchaseRate));
    }
  }
  const otherExpenses = addMoney(ZERO, ...approved.flatMap((b) => [m2(b.charges), ...((b.lines ?? []) as DocumentData[]).filter((l) => !l.itemBrandId).map((l) => m2(l.taxable))]));
  const contractTaxable = addMoney(ZERO, ...sos.docs.filter((s) => SO_ACTIVE.includes(s.get("status"))).map((s) => m2(s.get("taxable"))));
  const raDocs = ras.docs.map(withId);
  const advSos = soIdsWithAdvanceBill(raDocs);
  const rev = addMoney(ZERO, ...raDocs.filter((r) => RA_CERTIFIED.includes(r.status)).map((r) => raBilledTaxable(r, advSos)));
  const materialCost = costMap.get(projectId) ?? ZERO;
  const estProfit = subMoney(contractTaxable, addMoney(materialCost, otherExpenses, estRemaining));
  const actual = cmpMoney(rev, "0") > 0 ? subMoney(rev, addMoney(materialCost, otherExpenses)) : null;
  const summary: FinancialSummary = { contractTaxable, revenue: rev, materialCost, otherExpenses, estRemaining, unpricedLines, estProfit, estProfitPct: cmpMoney(contractTaxable, "0") > 0 ? percent(estProfit, contractTaxable) : null, actualMargin: actual, actualMarginPct: actual !== null ? percent(actual, rev) : null };

  // The figures the owner asked to see together. Every rupee is counted once; invoices are references, payments are money.
  const received = client?.paymentReceived ?? ZERO;
  const figures = {
    salesOrderValue: client?.contractValue ?? ZERO,
    materialDispatched: client?.dispatchedValue ?? ZERO,
    materialReceived: client?.receivedAtSiteValue ?? ZERO,
    runningBills: client?.runningBillTotal ?? ZERO,
    // Running bills raised but not yet paid by client receipts (what is still to receive on bills).
    runningBillsDue: client?.outstandingBilled ?? ZERO,
    tallyInvoiceValue: tally.invoiced,
    clientPaymentsReceived: received,
    outstandingInvoice: max0(subMoney(subMoney(tally.invoiced, tally.creditNotes), received)),
    unbilled: client?.unbilled ?? ZERO,
    remainingContractPayment: client?.remainingContract ?? ZERO,
    supplierPurchases: supplier.supplierBills,
    supplierPayments: supplier.paymentsMade,
    supplierOutstanding: supplier.outstanding,
    clientAdvances: client?.clientAdvances ?? ZERO,
    supplierAdvances: supplier.advances,
    advanceInvoicedNotReceived: tally.advanceNotReceived,
  };
  // The project's clients: parties of its live sales orders, plus anyone who paid (the client account lists payers only).
  const partyNames = await partiesById(orgId);
  const clientIds = new Set<string>([...sos.docs.filter((s) => SO_ACTIVE.includes(s.get("status"))).map((s) => s.get("partyId") as string), ...(client?.clients ?? []).map((x) => x.id)]);
  const clients = [...clientIds].filter(Boolean).map((id) => ({ id, name: partyNames.get(id)?.name ?? "—" }));
  return { client, supplier, summary, tally, figures, clients };
}

// ─────────────────────────── Company accounts overview ───────────────────────────

export type ProjectMoneyFigures = Awaited<ReturnType<typeof projectAccountsDashboardFs>>["figures"] & {
  creditNotes: string;
  clientOutstanding: string;
  poValue: string;
  /** Material delivered at sales-order rates minus running bills raised (both excl. GST): ready to bill. */
  deliveredNotBilled: string;
};
export type AccountsOverview = {
  totals: ProjectMoneyFigures;
  rows: { project: { id: string; code: string; name: string }; clients: { id: string; name: string }[]; figures: ProjectMoneyFigures }[];
  /** Purchases with no project (warehouse / office): shown apart, never added to project figures. */
  general: { poValue: string; supplierBills: string; supplierPayments: string; supplierOutstanding: string };
  projectCount: number;
};

/**
 * Company-wide accounts: the SAME per-project figures as each project's Accounts tab (projectAccountsDashboardFs,
 * so the two never disagree), summed over the projects the user may see, optionally narrowed to one project or one
 * client. Balances (outstanding, advances) are as of today. Warehouse / office purchases are reported separately.
 */
export async function accountsOverviewFs(actor: Actor, q: { projectId?: string; clientId?: string } = {}): Promise<AccountsOverview> {
  requirePermission(actor, "accounts.view");
  const orgId = actor.organizationId;
  const projects = [...(await projectsById(orgId)).values()].filter((p) => projectVisible(actor, p) && !p.archivedAt && (!q.projectId || p.id === q.projectId)).sort((a, b) => a.code.localeCompare(b.code));
  const rows: AccountsOverview["rows"] = [];
  // Bounded parallelism: each project is a handful of indexed queries.
  for (let i = 0; i < projects.length; i += 6) {
    const batch = projects.slice(i, i + 6);
    const dash = await Promise.all(batch.map((p) => projectAccountsDashboardFs(actor, p.id, { estimate: false })));
    batch.forEach((p, k) => {
      const d = dash[k]!;
      const clients = d.clients;
      if (q.clientId && !clients.some((c) => c.id === q.clientId)) return;
      rows.push({ project: { id: p.id, code: p.code, name: p.name }, clients, figures: { ...d.figures, creditNotes: d.tally.creditNotes, clientOutstanding: d.client?.outstandingBilled ?? ZERO, poValue: d.supplier.poValue, deliveredNotBilled: max0(subMoney(d.client?.deliveredValue ?? ZERO, d.client?.runningBillValue ?? ZERO)) } });
    });
  }
  const keys = Object.keys(rows[0]?.figures ?? {}) as (keyof ProjectMoneyFigures)[];
  const totals = Object.fromEntries(keys.map((k) => [k, addMoney(ZERO, ...rows.map((r) => r.figures[k]))])) as ProjectMoneyFigures;

  // Warehouse / office purchasing (no project) — only on the unfiltered, company-wide view.
  let general: AccountsOverview["general"] = { poValue: ZERO, supplierBills: ZERO, supplierPayments: ZERO, supplierOutstanding: ZERO };
  if (!q.projectId && !q.clientId) {
    const [pos, bills, pays] = await Promise.all([
      col(orgId, COL.purchaseOrders).where("projectId", "==", null).get(),
      col(orgId, COL.supplierBills).where("projectId", "==", null).get(),
      col(orgId, COL.payments).where("projectId", "==", null).where("direction", "==", "OUT").get(),
    ]);
    const approved = bills.docs.map(withId).filter((b) => BILL_APPROVED.includes(b.status));
    // A combined PO (no project) may carry lines allocated to project requirements: those count in the projects, not here.
    const poGeneral = pos.docs.map(withId).filter((p) => PO_COMMITTED.includes(p.status)).map((p) => addMoney(ZERO, ...((p.lines ?? []) as DocumentData[]).filter((l) => !l.requirementId).map((l) => m2(l.total))));
    general = {
      poValue: addMoney(ZERO, ...poGeneral),
      supplierBills: addMoney(ZERO, ...approved.map((b) => m2(b.total))),
      supplierPayments: addMoney(ZERO, ...pays.docs.map(withId).filter((p) => p.status === "POSTED" && !p.refundOfId).map((p) => m2(p.amount))),
      supplierOutstanding: addMoney(ZERO, ...approved.map((b) => max0(subMoney(m2(b.netPayable), addMoney(m2(b.paidAmount), m2(b.adjustedAmount)))))),
    };
  }
  return { totals, rows, general, projectCount: rows.length };
}

// ─────────────────────────── Transactions ───────────────────────────

export async function projectTransactionsFs(actor: Actor, projectId: string, limit = 200): Promise<ProjectTxn[]> {
  requirePermission(actor, "accounts.view");
  await assertProjectVisibleFs(actor, projectId);
  const orgId = actor.organizationId;
  const q = (name: CollectionName) => col(orgId, name).where("projectId", "==", projectId).get().then((s) => s.docs.map(withId));
  const [pays, ras, bills, notes, grns, challans, invs, files, parties] = await Promise.all([q(COL.payments), q(COL.raBills), q(COL.supplierBills), q(COL.adjustmentNotes), q(COL.grns), q(COL.challans), q(COL.invoiceRecords), col(orgId, COL.attachments).where("projectId", "==", projectId).where("deleted", "==", false).get(), partiesById(orgId)]);
  const pn = (id: string | null) => (id ? (parties.get(id)?.name ?? null) : null);
  const iso = (v: unknown) => (toDate(v) ?? new Date(0)).toISOString();
  const rows: (Omit<ProjectTxn, "proofs"> & { entity: string; id: string })[] = [
    ...pays.map((r) => ({ id: r.id, entity: "payment", key: `pay:${r.id}`, date: iso(r.paymentDate), kind: r.direction === "IN" ? "Client receipt" : r.refundOfId ? "Refund to client" : "Supplier payment", number: r.number, party: pn(r.partyId), amount: addMoney(m2(r.amount), m2(r.tdsAmount)), flow: (r.direction === "IN" ? "IN" : "OUT") as ProjectTxn["flow"], status: r.status, href: `/payments/${r.id}` })),
    ...ras.filter((r) => r.status !== "DRAFT").map((r) => ({ id: r.id, entity: "ra_bill", key: `ra:${r.id}`, date: iso(r.billDate), kind: `Running bill RA-${r.raNumber}`, number: r.number, party: pn(r.partyId), amount: m2(r.netPayable), flow: "NONE" as const, status: r.status, href: `/running-bills/${r.id}` })),
    ...invs.map((r) => ({ id: r.id, entity: "client_invoice", key: `inv:${r.id}`, date: iso(r.invoiceDate), kind: "Tally invoice (reference)", number: r.number, party: pn(r.partyId), amount: m2(r.total), flow: "NONE" as const, status: r.status, href: `/invoice-records/${r.id}` })),
    ...bills.filter((r) => r.status !== "DRAFT").map((r) => ({ id: r.id, entity: "supplier_bill", key: `bill:${r.id}`, date: iso(r.invoiceDate), kind: "Supplier bill", number: `${r.number} (${r.supplierInvoiceNo})`, party: pn(r.partyId), amount: m2(r.total), flow: "OUT" as const, status: r.status, href: `/supplier-bills/${r.id}` })),
    ...notes.filter((r) => r.status !== "DRAFT" && (r.partyRole === "SUPPLIER" || r.source === "EXTERNAL")).map((r) => ({ id: r.id, entity: "adjustment_note", key: `note:${r.id}`, date: iso(r.noteDate), kind: `${r.noteType === "CREDIT" ? "Credit" : "Debit"} note (${r.partyRole === "CLIENT" ? "client" : "supplier"})`, number: r.number, party: pn(r.partyId), amount: m2(r.total), flow: "NONE" as const, status: r.status, href: `/notes/${r.id}` })),
    ...grns.filter((r) => ["POSTED", "REVERSED"].includes(r.status)).map((r) => ({ id: r.id, entity: "grn", key: `grn:${r.id}`, date: iso(r.receiptDate), kind: r.poId ? "Material received from supplier" : "Material received at site", number: r.number, party: pn(r.partyId ?? null), amount: r.poId ? addMoney(ZERO, ...((r.lines ?? []) as DocumentData[]).map((l) => qtyTimesRate(dec.qty(l.acceptedQty ?? 0), dec.rate(l.unitCost ?? 0)))) : null, flow: "NONE" as const, status: r.status, href: `/site-receipts/${r.id}` })),
    ...challans.filter((r) => !["DRAFT", "CANCELLED"].includes(r.status)).map((r) => ({ id: r.id, entity: "challan", key: `dc:${r.id}`, date: iso(r.dispatchDate), kind: r.type === "CLIENT_DELIVERY" ? "Delivery to client" : "Site challan", number: r.number, party: null, amount: null, flow: "NONE" as const, status: r.status, href: `/challans/${r.id}` })),
  ];
  rows.sort((a, b) => b.date.localeCompare(a.date) || a.key.localeCompare(b.key));
  const proof = new Map<string, number>();
  for (const f of files.docs) proof.set(`${f.get("entityType")}:${f.get("entityId")}`, (proof.get(`${f.get("entityType")}:${f.get("entityId")}`) ?? 0) + 1);
  return rows.slice(0, limit).map(({ entity, id, ...r }) => ({ ...r, proofs: proof.get(`${entity}:${id}`) ?? 0 }));
}

// ─────────────────────────── Purchases per PO ───────────────────────────

export async function projectPurchasesFs(actor: Actor, projectId: string) {
  requirePermission(actor, "accounts.view");
  await assertProjectVisibleFs(actor, projectId);
  const orgId = actor.organizationId;
  const [pos, bills, pays, parties] = await Promise.all([
    col(orgId, COL.purchaseOrders).where("projectId", "==", projectId).get(),
    col(orgId, COL.supplierBills).where("projectId", "==", projectId).get(),
    col(orgId, COL.payments).where("projectId", "==", projectId).where("direction", "==", "OUT").get(),
    partiesById(orgId),
  ]);
  const billDocs = bills.docs.map(withId);
  const payDocs = pays.docs.map(withId).filter((p) => p.status === "POSTED" && !p.refundOfId);
  return pos.docs
    .map(withId)
    .filter((p) => p.purpose === "PROJECT" && !["DRAFT", "CANCELLED", "REJECTED", "PENDING_APPROVAL"].includes(p.status))
    .sort((a, b) => String(b.orderDate).localeCompare(String(a.orderDate)))
    .slice(0, 200)
    .map((p) => ({ id: p.id as string, number: p.number as string, status: p.status as string, orderDate: toDateReq(p.orderDate).toISOString(), supplier: { id: p.partyId as string, name: parties.get(p.partyId)?.name ?? "" }, financial: poFinancialFromDocs(p, billDocs.filter((b) => b.poId === p.id), payDocs.filter((x) => x.poId === p.id))! }));
}

// ─────────────────────────── Reconciliation (read-only) ───────────────────────────

/**
 * Stored counters vs their authoritative records, plus stock-vs-financial cross checks. Reports only —
 * nothing is changed. Must be empty.
 */
export async function accountsReconciliationFs(orgId: string) {
  const [bills, pays, allocs, moves, grns, ras, sos] = await Promise.all([col(orgId, COL.supplierBills).get(), col(orgId, COL.payments).get(), col(orgId, COL.paymentAllocations).get(), col(orgId, COL.stockMovements).get(), col(orgId, COL.grns).where("status", "==", "POSTED").get(), col(orgId, COL.raBills).get(), col(orgId, COL.salesOrders).get()]);
  const issues: { code: string; detail: string }[] = [];
  const byBill = new Map<string, string>();
  const byPay = new Map<string, string>();
  for (const a of allocs.docs) {
    if (a.get("reversedAt")) continue;
    if (a.get("supplierBillId")) byBill.set(a.get("supplierBillId"), addMoney(byBill.get(a.get("supplierBillId")) ?? ZERO, m2(a.get("amount"))));
    byPay.set(a.get("paymentId"), addMoney(byPay.get(a.get("paymentId")) ?? ZERO, m2(a.get("amount"))));
  }
  for (const b of bills.docs) { const actual = byBill.get(b.id) ?? ZERO; if (cmpMoney(m2(b.get("paidAmount")), actual) !== 0) issues.push({ code: "bill_paid", detail: `Bill ${b.get("number")}: stored paid ${m2(b.get("paidAmount"))}, allocations ${actual}` }); }
  const refunds = new Map<string, string>();
  for (const p of pays.docs) if (p.get("refundOfId") && p.get("status") === "POSTED") refunds.set(p.get("refundOfId"), addMoney(refunds.get(p.get("refundOfId")) ?? ZERO, m2(p.get("amount"))));
  for (const p of pays.docs) {
    if (p.get("refundOfId")) continue;
    const a = byPay.get(p.id) ?? ZERO;
    if (cmpMoney(m2(p.get("allocatedAmount")), a) !== 0) issues.push({ code: "payment_allocated", detail: `Payment ${p.get("number")}: stored allocated ${m2(p.get("allocatedAmount"))}, allocations ${a}` });
    const r = refunds.get(p.id) ?? ZERO;
    if (cmpMoney(m2(p.get("refundedAmount")), r) !== 0) issues.push({ code: "payment_refunded", detail: `Receipt ${p.get("number")}: stored refunded ${m2(p.get("refundedAmount"))}, refunds ${r}` });
  }
  // Stock vs financial: bills never move stock; every posted receipt line with accepted stock has a ledger entry.
  const srcIds = new Set(moves.docs.map((m) => m.get("sourceId")).filter(Boolean));
  for (const m of moves.docs) if (m.get("sourceType") === "supplier_bill") issues.push({ code: "bill_moved_stock", detail: `Stock movement ${m.get("code")} was posted from a supplier bill` });
  for (const g of grns.docs) if (((g.get("lines") ?? []) as DocumentData[]).some((l) => (l.acceptedQty ?? 0) > 0) && !srcIds.has(g.id)) issues.push({ code: "grn_no_stock", detail: `Posted receipt ${g.get("number")} has no stock ledger entry` });
  // Billing ceilings: live running-bill quantity per SO line never above the order quantity.
  const soLines = new Map<string, { qty: number; so: string }>();
  for (const s of sos.docs) for (const l of (s.get("lines") ?? []) as DocumentData[]) soLines.set(l.id, { qty: l.quantity ?? 0, so: s.get("number") });
  const billedBy = new Map<string, number>();
  for (const r of ras.docs) {
    if (r.get("status") === "CANCELLED") continue;
    const certified = RA_CERTIFIED.includes(r.get("status"));
    for (const l of (r.get("lines") ?? []) as DocumentData[]) if (l.soLineId) billedBy.set(l.soLineId, (billedBy.get(l.soLineId) ?? 0) + (certified ? (l.certifiedQty ?? 0) : (l.claimedQty ?? 0)));
  }
  for (const [id, q] of billedBy) { const s = soLines.get(id); if (s && q > s.qty) issues.push({ code: "billed_over_order", detail: `${s.so}: billed ${dec.qty(q)} of ${dec.qty(s.qty)} on one line` }); }
  return { errors: issues.length, issues };
}
