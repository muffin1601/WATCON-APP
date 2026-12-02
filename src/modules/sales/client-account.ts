import "server-only";
import { db, type Prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { addMoney, cmpMoney, qtyTimesRate, subMoney } from "@/lib/money";
import { canAny, type Actor } from "@/lib/permissions/definitions";
import { ForbiddenError } from "@/lib/errors";
import { assertProjectVisible, dec2, projectRequiredScoped } from "@/modules/commercial/core";
import { TRIGGERS, type Trigger } from "@/modules/commercial/payment-terms";
import { startOfToday } from "@/modules/tasks/rules";
import { RA_CERTIFIED } from "./shared";
import { soBillingPosition, soSiteReceivedByLine } from "./so-running-bill";
import { raInvoicedPositions, raValue } from "./invoice-record";
import { pctOf } from "@/lib/money";

/**
 * Client account position for a project (or one sales order) — workflow v2 · Phase 7.
 *
 *   contractValue         confirmed sales orders (client PO optional) + legacy active client POs that
 *                         have no confirmed sales order (incl. GST) — never both for the same contract
 *                         (one sales order: its total)
 *   invoiced              issued tax invoices, gross (proformas are requests, not billing)
 *   received              receipts allocated to tax invoices
 *   outstandingBilled     issued tax invoices: net receivable − received − credit notes
 *   overdue               part of outstandingBilled past its due date
 *   unbilled              contract − invoiced
 *   clientAdvances        money held, not yet set against a tax invoice:
 *                         unallocated receipts (after refunds) + proforma receipts not yet adjusted
 *   paymentReceived       all money received (allocated + advances held + advances already adjusted)
 *   remainingContract     contract − paymentReceived  (what the client still has to pay overall)
 *   nextMilestone         first payment milestone not yet covered by the money received
 *
 * Each rupee is counted once: an advance moves from "client advances" to "received" when it is
 * allocated or adjusted, so the totals never double-count it.
 */
export type ClientAccount = {
  scope: "PROJECT" | "SALES_ORDER";
  contractValue: string;
  invoiced: string;
  received: string;
  outstandingBilled: string;
  overdue: string;
  unbilled: string;
  clientAdvances: string;
  unallocatedReceipts: string;
  paymentReceived: string;
  remainingContract: string;
  /** Credit notes applied to the order's invoices (recorded from the accounting software): they reduce what the client owes. */
  creditNotes: string;
  /** Material delivered (site receipts / client deliveries) at sales-order selling rates, excl. GST. */
  deliveredValue: string;
  /** Live running bills (certified amount once certified, else claimed), excl. GST — shown, not added to invoiced. */
  runningBillValue: string;
  // ── Commercial stages (2026-12-01), all incl. GST; stages of the same obligation, never added together ──
  /** Material sent to site (dispatched challans + direct site deliveries + client deliveries) at SO rates incl. GST. */
  dispatchedValue: string;
  /** Material received at site (posted receipts) at SO rates incl. GST. */
  receivedAtSiteValue: string;
  /** Payment claims: live running bills submitted to the client, this-bill value only (never cumulative), incl. GST. */
  runningBillTotal: string;
  /** Running-bill value not yet covered by a (or legacy) invoice. */
  raNotInvoiced: string;
  /** Actual invoiced value split: recorded invoice records / legacy WATCON tax invoices (both are in `invoiced`). */
  recordInvoiced: string;
  legacyInvoiced: string;
  /** invoice records whose amount differs from the linked WATCON amounts (count). */
  discrepancies: number;
  nextMilestone: { soNumber: string; label: string; amount: string; dueNow: string; trigger: string; dueDate: string | null } | null;
  clients: { id: string; name: string }[];
};

const max0 = (v: string) => (cmpMoney(v, "0") > 0 ? v : "0.00");
const SO_ACTIVE = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"] as const;

export async function clientAccount(actor: Actor, opts: { projectId: string; soId?: string | null }): Promise<ClientAccount> {
  if (!canAny(actor, "invoice.view", "payments.view", "so.view")) throw new ForbiddenError();
  await assertProjectVisible(actor, opts.projectId);
  const org = actor.organizationId;
  let contract: string;
  let sos: { id: string; number: string; partyId: string; milestones: { label: string; amount: Prisma.Decimal; trigger: string; dueDate: Date | null; sortOrder: number }[] }[];
  if (opts.soId) {
    const so = await db.salesOrder.findFirst({ where: { AND: [{ id: opts.soId, projectId: opts.projectId }, projectRequiredScoped(actor) as Prisma.SalesOrderWhereInput] }, include: { milestones: true } });
    if (!so) throw new NotFoundError("Sales order");
    contract = dec2(so.total);
    sos = [so];
  } else {
    const [cpo, soRows] = await Promise.all([
      db.clientPo.aggregate({ where: { organizationId: org, projectId: opts.projectId, status: { in: ["ACTIVE", "COMPLETED"] }, salesOrders: { none: { status: { in: [...SO_ACTIVE] } } } }, _sum: { total: true } }),
      db.salesOrder.findMany({ where: { organizationId: org, projectId: opts.projectId, status: { in: [...SO_ACTIVE] } }, include: { milestones: true }, orderBy: { orderDate: "asc" } }),
    ]);
    contract = addMoney(dec2(cpo._sum.total), ...soRows.map((s) => dec2(s.total)));
    sos = soRows;
  }
  const invWhere: Prisma.ClientInvoiceWhereInput = { organizationId: org, projectId: opts.projectId, status: { not: "CANCELLED" }, ...(opts.soId ? { soId: opts.soId } : {}) };
  const [invoices, receipts] = await Promise.all([
    db.clientInvoice.findMany({ where: invWhere, select: { id: true, soId: true, kind: true, source: true, status: true, dueDate: true, total: true, netReceivable: true, receivedAmount: true, adjustedAmount: true, advanceRecovery: true, discrepancyAmount: true } }),
    db.payment.findMany({ where: { organizationId: org, projectId: opts.projectId, direction: "IN", status: "POSTED", ...(opts.soId ? { soId: opts.soId } : {}) }, select: { amount: true, tdsAmount: true, allocatedAmount: true, refundedAmount: true, party: { select: { id: true, name: true } } } }),
  ]);
  const today = startOfToday();
  const tax = invoices.filter((i) => i.kind === "TAX_INVOICE" && i.status !== "DRAFT");
  const proformas = invoices.filter((i) => i.kind === "PROFORMA");
  const outstandingOf = (i: (typeof tax)[number]) => max0(subMoney(subMoney(dec2(i.netReceivable), dec2(i.receivedAmount)), dec2(i.adjustedAmount)));
  const invoiced = addMoney("0", ...tax.map((i) => dec2(i.total)));
  const received = addMoney("0", ...tax.map((i) => dec2(i.receivedAmount)));
  const outstandingBilled = addMoney("0", ...tax.map(outstandingOf));
  const overdue = addMoney("0", ...tax.filter((i) => i.dueDate && i.dueDate < today).map(outstandingOf));
  const proformaReceived = addMoney("0", ...proformas.map((i) => dec2(i.receivedAmount)));
  const advanceAdjusted = addMoney("0", ...tax.map((i) => dec2(i.advanceRecovery)));
  // One order: only receipts recorded against that order count (their unallocated part is its advance).
  // Project: every receipt. An allocated rupee sits in "received", the rest in advances — never both.
  const unallocatedReceipts = addMoney("0", ...receipts.map((p) => max0(subMoney(subMoney(addMoney(dec2(p.amount), dec2(p.tdsAmount)), dec2(p.allocatedAmount)), dec2(p.refundedAmount)))));
  const creditNotes = addMoney("0", ...tax.map((i) => dec2(i.adjustedAmount)));
  const proformaHeld = max0(subMoney(proformaReceived, advanceAdjusted));
  const clientAdvances = addMoney(unallocatedReceipts, proformaHeld);
  const paymentReceived = addMoney(received, proformaReceived, unallocatedReceipts);

  // Delivered value and running bills, per confirmed order (each order's own lines / bills; nothing shared).
  const [positions, raBills, siteRecv] = await Promise.all([
    Promise.all(sos.map((so) => soBillingPosition(db, so.id).then((p) => p.lines))),
    db.raBill.findMany({ where: { organizationId: org, projectId: opts.projectId, status: { not: "CANCELLED" }, ...(opts.soId ? { soId: opts.soId } : {}) }, select: { id: true, status: true, claimedAmount: true, certifiedAmount: true, gstAmount: true } }),
    Promise.all(sos.map((so) => soSiteReceivedByLine(db, so.id))),
  ]);
  const material = positions.flat().filter((l) => l.kind === "MATERIAL");
  const withGst = (qty: string, rate: string, gst: string) => {
    const v = qtyTimesRate(qty, rate);
    return addMoney(v, pctOf(v, gst));
  };
  const deliveredValue = addMoney("0", ...material.map((l) => qtyTimesRate(l.delivered, l.rate)));
  const dispatchedValue = addMoney("0", ...material.map((l) => withGst(l.delivered, l.rate, l.gstRate)));
  const recvMap = new Map(siteRecv.flatMap((m) => [...m]));
  const receivedAtSiteValue = addMoney("0", ...material.map((l) => withGst(recvMap.get(l.soLineId) ?? "0", l.rate, l.gstRate)));
  const runningBillValue = addMoney("0", ...raBills.map((b) => ((RA_CERTIFIED as readonly string[]).includes(b.status) ? dec2(b.certifiedAmount) : dec2(b.claimedAmount))));
  // Payment claims = bills submitted to the client; each bill stores only its own (this-bill) value.
  const claims = raBills.filter((b) => !["DRAFT", "INTERNAL_REVIEW"].includes(b.status));
  const runningBillTotal = addMoney("0", ...claims.map(raValue));
  const raPos = await raInvoicedPositions(db, claims.map((b) => b.id));
  const raNotInvoiced = addMoney(
    "0",
    ...claims.map((b) => {
      const p = raPos.get(b.id);
      return p?.legacyNumber ? "0.00" : max0(subMoney(raValue(b), p?.recorded ?? "0"));
    }),
  );
  const recordInvoiced = addMoney("0", ...tax.filter((i) => i.source === "EXTERNAL").map((i) => dec2(i.total)));
  const legacyInvoiced = addMoney("0", ...tax.filter((i) => i.source === "WATCON").map((i) => dec2(i.total)));
  const discrepancies = tax.filter((i) => i.source === "EXTERNAL" && cmpMoney(dec2(i.discrepancyAmount), "0") !== 0).length;

  // Next payment milestone: walk the schedules in order until the money received no longer covers them.
  let nextMilestone: ClientAccount["nextMilestone"] = null;
  let cash = paymentReceived;
  for (const so of sos) {
    const own = opts.soId ? cash : addMoney(...invoices.filter((i) => i.soId === so.id).map((i) => dec2(i.receivedAmount)));
    let covered = own;
    for (const m of [...so.milestones].sort((a, b) => a.sortOrder - b.sortOrder)) {
      const amt = dec2(m.amount);
      if (cmpMoney(covered, amt) >= 0) {
        covered = subMoney(covered, amt);
        continue;
      }
      nextMilestone = { soNumber: so.number, label: m.label, amount: amt, dueNow: subMoney(amt, covered), trigger: TRIGGERS[m.trigger as Trigger] ?? m.trigger, dueDate: m.dueDate?.toISOString().slice(0, 10) ?? null };
      break;
    }
    if (nextMilestone) break;
    if (opts.soId) cash = "0";
  }

  return {
    scope: opts.soId ? "SALES_ORDER" : "PROJECT",
    contractValue: contract,
    invoiced,
    received,
    outstandingBilled,
    overdue,
    unbilled: max0(subMoney(contract, invoiced)),
    clientAdvances,
    unallocatedReceipts,
    paymentReceived,
    creditNotes,
    remainingContract: max0(subMoney(subMoney(contract, paymentReceived), creditNotes)),
    deliveredValue,
    runningBillValue,
    dispatchedValue,
    receivedAtSiteValue,
    runningBillTotal,
    raNotInvoiced,
    recordInvoiced,
    legacyInvoiced,
    discrepancies,
    nextMilestone,
    clients: [...new Map(receipts.map((r) => [r.party.id, r.party])).values()],
  };
}
