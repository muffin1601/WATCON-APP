import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { dec } from "@/lib/firebase/numbers";
import { COL } from "@/lib/firebase/paths";
import { col, ref } from "@/lib/firebase/store";
import { addMoney, cmpMoney, pctOf, qtyTimesRate, subMoney } from "@/lib/money";
import { canAny } from "@/lib/permissions/definitions";
import { assertProjectVisibleFs, DRIVING_SO, partiesById, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { TRIGGERS, type Trigger } from "@/modules/commercial/payment-terms";
import type { Api } from "./client-account.types";
import { computeRaSettlement, readSettlementDocs } from "./ra-settlement.fs";
import { RA_CERTIFIED } from "./shared";
import { docs, readSoBills, soBillingPositionFs, soSiteReceivedByLineFs } from "./so-running-bill.fs";

/**
 * Client account position on Firestore — same figures as client-account.pg.ts (client money settles running bills,
 * the rest is the client's advance) plus the Tally invoice records:
 *   tallyInvoiceValue          live external invoice records (reference only — never "paid")
 *   outstandingInvoiceAmount   invoice value not yet covered by money received (indicative)
 *   unbilledByInvoice          contract − invoiced
 *   advanceInvoicedNotReceived advance invoiced in Tally minus advance money received: an unpaid advance invoice is NOT money
 */
type D = DocumentData & { id: string };
const m2 = (v: unknown) => dec.money(v ?? 0);
const max0 = (v: string) => (cmpMoney(v, "0") > 0 ? v : "0.00");
const certified = (s: unknown) => (RA_CERTIFIED as readonly string[]).includes(String(s));
const raValue = (b: D) => addMoney(certified(b.status) ? m2(b.certifiedAmount) : m2(b.claimedAmount), m2(b.gstAmount));

export const clientAccount: Api["clientAccount"] = async (actor, opts) => {
  if (!canAny(actor, "payments.view", "so.view", "rabill.view")) throw new ForbiddenError();
  await assertProjectVisibleFs(actor, opts.projectId);
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const [soSnap, cpoSnap, payDocs, billDocs, invDocs, parties, settleDocs] = await Promise.all([
    col(orgId, COL.salesOrders).where("projectId", "==", opts.projectId).get(),
    col(orgId, COL.clientPos).where("projectId", "==", opts.projectId).get(),
    col(orgId, COL.payments).where("projectId", "==", opts.projectId).where("direction", "==", "IN").where("status", "==", "POSTED").get(),
    col(orgId, COL.raBills).where("projectId", "==", opts.projectId).get(),
    col(orgId, COL.invoiceRecords).where("projectId", "==", opts.projectId).get(),
    partiesById(orgId),
    readSettlementDocs(null, orgId, opts.projectId),
  ]);
  const allSos = docs(soSnap);
  const driving = allSos.filter((s) => (DRIVING_SO as readonly string[]).includes(s.status)).sort((a, b) => String(a.orderDate).localeCompare(String(b.orderDate)));
  let sos: D[];
  let contract: string;
  if (opts.soId) {
    const so = allSos.find((s) => s.id === opts.soId);
    if (!so || !visible(so.projectId)) throw new NotFoundError("Sales order");
    sos = [so];
    contract = m2(so.total);
  } else {
    const cpos = docs(cpoSnap).filter((c) => ["ACTIVE", "COMPLETED"].includes(c.status) && !driving.some((s) => s.clientPoId === c.id));
    contract = addMoney("0", ...cpos.map((c) => m2(c.total)), ...driving.map((s) => m2(s.total)));
    sos = driving;
  }
  const receipts = docs(payDocs).filter((p) => !opts.soId || p.soId === opts.soId);
  const settlement = computeRaSettlement(settleDocs);
  const scopedBills = [...settlement.bills.values()].filter((b) => !opts.soId || b.soId === opts.soId);
  const scopedReceipts = [...settlement.receipts.values()].filter((r) => !opts.soId || r.soId === opts.soId);
  const received = addMoney("0", ...scopedBills.map((b) => b.paid));
  const outstandingBilled = addMoney("0", ...scopedBills.map((b) => max0(subMoney(b.due, b.paid))));
  const unallocatedReceipts = addMoney("0", ...scopedReceipts.map((r) => r.free));
  const clientAdvances = unallocatedReceipts;
  // Advance taken back on running bills is client money too (it is out of the bills' due, not in `paid`).
  const advanceRecovered = addMoney("0", ...scopedBills.map((b) => b.recovered));
  const paymentReceived = addMoney(received, advanceRecovered, unallocatedReceipts);

  const raBills = docs(billDocs).filter((b) => b.status !== "CANCELLED" && (!opts.soId || b.soId === opts.soId));
  const positions = await Promise.all(sos.map(async (so) => (await soBillingPositionFs(null, orgId, so.id)).lines));
  const siteRecv = await Promise.all(sos.map((so) => soSiteReceivedByLineFs(null, orgId, so.id)));
  void readSoBills;
  const material = positions.flat().filter((l) => l.kind === "MATERIAL");
  const withGst = (qty: string, rate: string, gst: string) => {
    const v = qtyTimesRate(qty, rate);
    return addMoney(v, pctOf(v, gst));
  };
  const deliveredValue = addMoney("0", ...material.map((l) => qtyTimesRate(l.delivered, l.rate)));
  const dispatchedValue = addMoney("0", ...material.map((l) => withGst(l.delivered, l.rate, l.gstRate)));
  const recvMap = new Map(siteRecv.flatMap((m) => [...m]));
  const receivedAtSiteValue = addMoney("0", ...material.map((l) => withGst(recvMap.get(l.soLineId) ?? "0", l.rate, l.gstRate)));
  const runningBillValue = addMoney("0", ...raBills.map((b) => (certified(b.status) ? m2(b.certifiedAmount) : m2(b.claimedAmount))));
  const runningBillTotal = addMoney("0", ...raBills.filter((b) => !["DRAFT", "INTERNAL_REVIEW"].includes(b.status)).map(raValue));

  // Tally invoice records (reference only).
  const inv = docs(invDocs).filter((i) => i.status !== "CANCELLED" && (!opts.soId || i.soId === opts.soId));
  const tallyInvoiceValue = addMoney("0", ...inv.map((i) => m2(i.total)));
  const advanceInvoiced = addMoney("0", ...inv.filter((i) => i.kind === "ADVANCE").map((i) => m2(i.total)));
  const moneyReceived = addMoney("0", ...receipts.map((p) => m2(p.amount)));
  const advanceInvoicedNotReceived = max0(subMoney(advanceInvoiced, moneyReceived));

  let nextMilestone: Awaited<ReturnType<Api["clientAccount"]>>["nextMilestone"] = null;
  let cash = paymentReceived;
  for (const so of sos) {
    const own = opts.soId ? cash : addMoney("0", ...[...settlement.bills.values()].filter((b) => b.soId === so.id).flatMap((b) => [b.paid, b.recovered]), ...[...settlement.receipts.values()].filter((r) => r.soId === so.id).map((r) => r.free));
    let covered = own;
    for (const m of [...((so.milestones ?? []) as DocumentData[])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))) {
      const amt = m2(m.amount);
      if (cmpMoney(covered, amt) >= 0) {
        covered = subMoney(covered, amt);
        continue;
      }
      nextMilestone = { soNumber: so.number, label: m.label, amount: amt, dueNow: subMoney(amt, covered), trigger: TRIGGERS[m.trigger as Trigger] ?? m.trigger, dueDate: m.dueDate ?? null };
      break;
    }
    if (nextMilestone) break;
    if (opts.soId) cash = "0";
  }
  const clients = [...new Map(receipts.map((r) => [r.partyId as string, { id: r.partyId as string, name: parties.get(r.partyId)?.name ?? "—" }])).values()];
  void ref;
  return {
    scope: opts.soId ? "SALES_ORDER" : "PROJECT",
    contractValue: contract,
    received,
    outstandingBilled,
    unbilled: max0(subMoney(contract, runningBillTotal)),
    clientAdvances,
    unallocatedReceipts,
    paymentReceived,
    remainingContract: max0(subMoney(contract, paymentReceived)),
    deliveredValue,
    runningBillValue,
    dispatchedValue,
    receivedAtSiteValue,
    runningBillTotal,
    tallyInvoiceValue,
    outstandingInvoiceAmount: max0(subMoney(tallyInvoiceValue, paymentReceived)),
    unbilledByInvoice: max0(subMoney(contract, tallyInvoiceValue)),
    advanceInvoicedNotReceived,
    nextMilestone,
    clients,
  };
};

type RaStatus = Awaited<ReturnType<Api["soBillingLists"]>>["raBills"][number]["status"];
type PayStatus = Awaited<ReturnType<Api["soBillingLists"]>>["receipts"][number]["status"];
export const soBillingLists: Api["soBillingLists"] = async (actor, soId) => {
  const orgId = actor.organizationId;
  const visible = await requiredScopeFilter(actor);
  const so = await ref(orgId, COL.salesOrders, soId).get();
  if (!so.exists || !visible(so.get("projectId"))) throw new NotFoundError("Sales order");
  const [bills, pays] = await Promise.all([
    canAny(actor, "rabill.view") ? col(orgId, COL.raBills).where("soId", "==", soId).get() : null,
    canAny(actor, "payments.view") ? col(orgId, COL.payments).where("soId", "==", soId).get() : null,
  ]);
  return {
    raBills: (bills?.docs ?? []).map((d) => ({ id: d.id, number: d.get("number") as string, raNumber: d.get("raNumber") as number, status: d.get("status") as RaStatus, netPayable: m2(d.get("netPayable")) })).sort((a, b) => a.raNumber - b.raNumber),
    receipts: (pays?.docs ?? []).map((d) => ({ id: d.id, number: d.get("number") as string, status: d.get("status") as PayStatus, amount: m2(d.get("amount")), paymentDate: new Date(`${d.get("paymentDate")}T00:00:00.000Z`) })).sort((a, b) => a.paymentDate.getTime() - b.paymentDate.getTime()),
  };
};
