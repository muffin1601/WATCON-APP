import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { projectAccountsDashboard, projectPurchases } from "@/modules/insights/project-accounts";
import { billAction, billPrefillFromPo, createBill } from "@/modules/payables/bills";
import { createPayment, refundClientAdvance, reverseAllocation } from "@/modules/payables/payments";
import { createPo, getPo, poAction } from "@/modules/procurement/po";
import { clientAccount } from "@/modules/sales/client-account";
import { clientInvoiceAction, createClientInvoice } from "@/modules/sales/invoice";
import { createMilestoneInvoice } from "@/modules/sales/milestone-billing";
import { acceptRaBill, acceptRaBillAndInvoice, prepareRaBillPayment, raBillPaymentTarget } from "@/modules/sales/quick-bill";
import { getRaBill, raBillAction } from "@/modules/sales/ra-bill";
import { createSalesOrder, salesOrderAction } from "@/modules/sales/sales-order";
import { generateSoRunningBill } from "@/modules/sales/so-running-bill";
import { cancelInvoiceRecord, financialYearOf, legacyInvoiceReport, linkLegacyInvoiceToRecord, listInvoiceRecords, recordInvoiceRecord, soRaInvoicing } from "@/modules/sales/invoice-record";
import { issueMaterialToSite } from "@/modules/stores/site-issue";
import { PDF, commercialFixture, coverWithSalesOrder, day, errorOf, key, receiveWithProof, type CFx } from "./commercial-helpers";

/**
 * External invoice register + client payments + project accounts (2026-12-01).
 * WATCON generates running bills only; official invoices are made in your accounting software and recorded here.
 */

let fx: CFx;
beforeEach(async () => {
  fx = await commercialFixture();
});

type M = "salesOrder" | "raBill" | "clientInvoice" | "purchaseOrder" | "supplierBill";
const v = async (model: M, id: string) => (await (db[model] as unknown as { findUniqueOrThrow: (a: object) => Promise<{ version: number }> }).findUniqueOrThrow({ where: { id } })).version;
const doc = { fileName: "Invoice-record.pdf", bytes: PDF };
const ac = () => fx.roles.ac.actor;

/** SO: 100 bags @ ₹1,000 + 18% GST = ₹1,18,000 (optionally with a 50/40/10 schedule). */
async function confirmedSo(opts: { milestones?: boolean } = {}) {
  const so = await createSalesOrder(fx.roles.pm.actor, {
    projectId: fx.p1.id,
    partyId: fx.client.id,
    orderDate: day(-5),
    lines: [{ kind: "MATERIAL", itemBrandId: fx.ibUltra.id, quantity: "100", rate: "1000", gstRate: "18" }],
    ...(opts.milestones
      ? {
          milestones: [
            { label: "Advance", basis: "PERCENT", value: "50", trigger: "ADVANCE" },
            { label: "On delivery", basis: "PERCENT", value: "40", trigger: "ON_DELIVERY" },
            { label: "On installation", basis: "PERCENT", value: "10", trigger: "ON_INSTALLATION" },
          ],
        }
      : {}),
  });
  await salesOrderAction(fx.roles.pm.actor, so.id, "submit", { version: await v("salesOrder", so.id) });
  return db.salesOrder.findUniqueOrThrow({ where: { id: so.id }, include: { lines: true, milestones: { orderBy: { sortOrder: "asc" } } } });
}

/** Site challan from the warehouse, received at site with photo proof. */
async function issueAndReceive(qty: string) {
  const c = await issueMaterialToSite(fx.roles.sk.actor, { projectId: fx.p1.id, fromLocationId: fx.warehouse.id, clientKey: key(), lines: [{ itemBrandId: fx.ibUltra.id, quantity: qty }] });
  const line = await db.challanLine.findFirstOrThrow({ where: { challanId: c.id } });
  await receiveWithProof(fx.roles.se.actor, { clientKey: key(), challanId: c.id, receiptDate: day(), lines: [{ challanLineId: line.id, receivedQty: qty }] });
}

/** Next running bill for everything delivered and not billed, submitted to the client. */
async function submittedBill(soId: string, isFinal = false) {
  const b = await generateSoRunningBill(fx.roles.pm.actor, { soId, isFinal });
  await raBillAction(fx.roles.pm.actor, b.id, "submit_review", { version: await v("raBill", b.id) });
  return db.raBill.findUniqueOrThrow({ where: { id: b.id } });
}

const recorded = (soId: string, input: Record<string, unknown>, actor = ac(), file: typeof doc | null = doc) =>
  recordInvoiceRecord(actor, { soId, invoiceDate: day(), idempotencyKey: key(), ...input }, file);
const receipt = (input: Record<string, unknown>, proof = true) =>
  createPayment(ac(), { direction: "IN", partyId: fx.client.id, projectId: fx.p1.id, paymentDate: day(), mode: "BANK_TRANSFER", reference: `UTR-${key().slice(0, 6)}`, idempotencyKey: key(), allocations: [], ...input }, proof ? { fileName: "utr.png", bytes: PDF } : null);
const inv = (id: string) => db.clientInvoice.findUniqueOrThrow({ where: { id } });

describe("External invoice register", () => {
  it("full workflow: SO → challan → site receipt → running bill → invoice → partial + full payment → accounts", async () => {
    const so = await confirmedSo();
    // Material planning picked the order up (existing stock in the warehouse covers it — nothing to purchase).
    const req = await db.materialRequirement.findFirstOrThrow({ where: { projectId: fx.p1.id, itemBrandId: fx.ibUltra.id } });
    expect(req.requiredQty.toString()).toBe("100");
    await issueAndReceive("40");
    const ra = await submittedBill(so.id);
    expect(ra.claimedAmount.toString()).toBe("40000");
    await acceptRaBill(fx.roles.pm.actor, ra.id, {}); // client accepted: certify only, no invoice generated
    expect((await db.raBill.findUniqueOrThrow({ where: { id: ra.id } })).status).toBe("CLIENT_CERTIFIED");
    expect(await db.clientInvoice.count({ where: { raBillId: ra.id } })).toBe(0);

    const r = await recorded(so.id, { basis: "RUNNING_BILL", invoiceNumber: "WAT/001/26-27", taxable: "40000", cgst: "3600", sgst: "3600", total: "47200", raAllocations: [{ raBillId: ra.id, amount: "47200" }] });
    const i = await inv(r.id);
    expect(i).toMatchObject({ source: "EXTERNAL", number: "WAT/001/26-27", status: "ISSUED", kind: "TAX_INVOICE", financialYear: financialYearOf(day()), externalBasis: "RUNNING_BILL", raBillId: null, soId: so.id });
    expect(i.total.toString()).toBe("47200");
    expect(i.discrepancyAmount.toString()).toBe("0");
    expect(i.createdById).toBe(ac().id);
    // The original document is stored with it.
    expect(await db.attachment.count({ where: { entityType: "client_invoice", entityId: r.id, category: "INVOICE_RECORD_FILE" } })).toBe(1);
    // The running bill is fully covered; WATCON never generated an invoice line.
    expect((await soRaInvoicing(db, so.id))[0]).toMatchObject({ value: "47200.00", invoiced: "47200.00", remaining: "0.00" });
    expect(await db.invoiceLine.count({ where: { invoiceId: r.id } })).toBe(0);
    expect((await getRaBill(ac(), ra.id)).recorded).toMatchObject({ remaining: "0.00", invoiced: "47200.00" });

    // Partial then full payment against the invoice.
    await receipt({ amount: "20000", soId: so.id, allocations: [{ documentId: r.id, amount: "20000" }] });
    expect((await inv(r.id)).status).toBe("PARTIALLY_PAID");
    await receipt({ amount: "27200", soId: so.id, allocations: [{ documentId: r.id, amount: "27200" }] });
    expect((await inv(r.id)).status).toBe("PAID");

    const a = await clientAccount(ac(), { projectId: fx.p1.id, soId: so.id });
    expect(a).toMatchObject({
      contractValue: "118000.00",
      dispatchedValue: "47200.00",
      receivedAtSiteValue: "47200.00",
      runningBillTotal: "47200.00",
      raNotInvoiced: "0.00",
      recordInvoiced: "47200.00",
      legacyInvoiced: "0.00",
      invoiced: "47200.00",
      paymentReceived: "47200.00",
      received: "47200.00",
      clientAdvances: "0.00",
      outstandingBilled: "0.00",
      unbilled: "70800.00",
      remainingContract: "70800.00",
    });
    // Project accounts and the register agree.
    const d = await projectAccountsDashboard(ac(), fx.p1.id);
    expect(d.client).toMatchObject({ invoiced: "47200.00", paymentReceived: "47200.00", outstandingBilled: "0.00" });
    const list = await listInvoiceRecords(ac(), { projectId: fx.p1.id });
    expect(list.summary).toMatchObject({ invoiced: "47200.00", received: "47200.00", outstanding: "0.00" });
    expect(list.rows[0]!.runningBills.map((b) => b.raNumber)).toEqual([1]);
  });

  it("no internal invoice generation: WATCON refuses to create, issue or auto-raise invoices", async () => {
    const so = await confirmedSo({ milestones: true });
    await issueAndReceive("10");
    const ra = await submittedBill(so.id);
    expect((await errorOf(acceptRaBillAndInvoice(ac(), ra.id, {}))).message).toMatch(/does not generate invoices/);
    expect((await db.raBill.findUniqueOrThrow({ where: { id: ra.id } })).status).toBe("SUBMITTED"); // nothing half-done
    expect((await errorOf(prepareRaBillPayment(ac(), ra.id))).message).toMatch(/does not generate invoices/);
    await acceptRaBill(fx.roles.pm.actor, ra.id, {});
    expect((await errorOf(createClientInvoice(ac(), { source: "RA", raBillId: ra.id, invoiceDate: day() }))).message).toMatch(/does not generate invoices/);
    expect((await errorOf(createMilestoneInvoice(ac(), { milestoneId: so.milestones[0]!.id, invoiceDate: day(), amount: "1000" }))).message).toMatch(/does not generate invoices/);
    // "Record client payment" on the bill only points at the order (advance) — nothing is created.
    const target = await raBillPaymentTarget(ac(), ra.id);
    expect(target).toMatchObject({ invoiceId: null, soId: so.id, projectId: fx.p1.id });
    expect(await db.clientInvoice.count({ where: { organizationId: fx.org.id } })).toBe(0);
  });

  it("validations: mandatory document, exact amounts, duplicate numbers per company + financial year, idempotent submit", async () => {
    const so = await confirmedSo();
    await issueAndReceive("20");
    const ra = await submittedBill(so.id); // ₹23,600
    const base = { basis: "RUNNING_BILL", taxable: "10000", cgst: "900", sgst: "900", total: "11800", raAllocations: [{ raBillId: ra.id, amount: "11800" }] };
    expect((await errorOf(recorded(so.id, { ...base, invoiceNumber: "T-1" }, ac(), null))).message).toMatch(/Upload the original invoice/);
    expect((await errorOf(recorded(so.id, { ...base, invoiceNumber: "T-1", total: "11000" }))).message).toMatch(/exactly as on the invoice/);
    expect((await errorOf(recorded(so.id, { ...base, invoiceNumber: "T-1", igst: "1800", total: "13600" }))).message).toMatch(/not both/);
    expect((await errorOf(recorded(so.id, { ...base, invoiceNumber: "T-1", invoiceDate: day(), financialYear: "2019-20" }))).message).toMatch(/belongs to financial year/);

    const k = key();
    const first = await recordInvoiceRecord(ac(), { soId: so.id, invoiceDate: day(), idempotencyKey: k, ...base, invoiceNumber: "T-1" }, doc);
    const again = await recordInvoiceRecord(ac(), { soId: so.id, invoiceDate: day(), idempotencyKey: k, ...base, invoiceNumber: "T-1" }, doc);
    expect(again.id).toBe(first.id); // double tap → one record
    // Same number in the same financial year (any case) is refused; another year is allowed.
    expect((await errorOf(recorded(so.id, { ...base, invoiceNumber: "t-1" }))).message).toMatch(/already recorded/);
    const lastYear = `${Number(financialYearOf(day()).slice(0, 4)) - 1}-06-15`;
    const other = await recorded(so.id, { ...base, invoiceNumber: "T-1", invoiceDate: lastYear });
    expect((await inv(other.id)).financialYear).toBe(financialYearOf(lastYear));
    // The bill is now fully covered: the same running-bill amount can never be allocated again.
    expect((await errorOf(recorded(so.id, { ...base, invoiceNumber: "T-2" }))).message).toMatch(/only ₹0.00 can still be allocated/);
    // Unauthorised users cannot record.
    expect((await errorOf(recorded(so.id, { ...base, invoiceNumber: "T-3" }, fx.roles.vw.actor))).message).toMatch(/permission/);
    expect((await errorOf(recorded(so.id, { ...base, invoiceNumber: "T-3" }, fx.roles.pm.actor))).message).toMatch(/permission/);
  });

  it("partial invoicing across running bills of one order; discrepancies need a reconciliation note and are never adjusted", async () => {
    const so = await confirmedSo();
    await issueAndReceive("40");
    const ra1 = await submittedBill(so.id); // ₹47,200
    await issueAndReceive("30");
    const ra2 = await submittedBill(so.id); // ₹35,400
    // A draft bill cannot be invoiced.
    await issueAndReceive("10");
    const draft = await generateSoRunningBill(fx.roles.pm.actor, { soId: so.id });
    expect((await errorOf(recorded(so.id, { basis: "RUNNING_BILL", invoiceNumber: "X-0", taxable: "10000", cgst: "900", sgst: "900", total: "11800", raAllocations: [{ raBillId: draft.id, amount: "11800" }] }))).message).toMatch(/not submitted/);

    // Invoice 1: all of RA-1 and part of RA-2.
    const i1 = await recorded(so.id, { basis: "RUNNING_BILL", invoiceNumber: "X-1", taxable: "50000", cgst: "4500", sgst: "4500", total: "59000", raAllocations: [{ raBillId: ra1.id, amount: "47200" }, { raBillId: ra2.id, amount: "11800" }] });
    // Invoice 2: the rest of RA-2, but shows ₹1 more (rounding) — recorded as is, with a note.
    const rest = { basis: "RUNNING_BILL", invoiceNumber: "X-2", taxable: "20001", cgst: "1800", sgst: "1800", total: "23601", raAllocations: [{ raBillId: ra2.id, amount: "23600" }] };
    expect((await errorOf(recorded(so.id, rest))).message).toMatch(/Explain the difference/);
    const i2 = await recorded(so.id, { ...rest, reconciliationNote: "rounded the taxable value" });
    const rec = await inv(i2.id);
    expect(rec.total.toString()).toBe("23601"); // the amount, untouched
    expect(rec.discrepancyAmount.toString()).toBe("1");
    expect(rec.reconciledById).toBe(ac().id);
    // Over-allocating RA-2 is refused.
    expect((await errorOf(recorded(so.id, { basis: "RUNNING_BILL", invoiceNumber: "X-3", taxable: "100", total: "100", raAllocations: [{ raBillId: ra2.id, amount: "100" }] }))).message).toMatch(/only ₹0.00/);
    const pos = await soRaInvoicing(db, so.id);
    expect(pos.map((p) => [p.raNumber, p.invoiced, p.remaining])).toEqual([
      [1, "47200.00", "0.00"],
      [2, "35400.00", "0.00"],
    ]);
    const a = await clientAccount(ac(), { projectId: fx.p1.id, soId: so.id });
    expect(a).toMatchObject({ runningBillTotal: "82600.00", recordInvoiced: "82601.00", raNotInvoiced: "0.00", discrepancies: 1, outstandingBilled: "82601.00" });
    // The next bill's statement counts each rupee once: invoices outstanding, nothing "not invoiced" twice.
    await issueAndReceive("5");
    const prev = await db.raBill.findUniqueOrThrow({ where: { id: draft.id } });
    expect(prev.status).toBe("DRAFT");
    const refreshed = await generateSoRunningBill(fx.roles.pm.actor, { soId: so.id });
    expect((await db.raBill.findUniqueOrThrow({ where: { id: refreshed.id } })).previousOutstanding.toString()).toBe("82601");
    expect(i1.discrepancy).toBe("0.00");
  });

  it("advance / milestone invoices before delivery, advance payments, no duplicate charge, multiple payments, full settlement", async () => {
    const so = await confirmedSo({ milestones: true }); // advance 50% = ₹59,000
    // 1. Client pays ₹10,000 before any invoice → advance on the order.
    const adv = await receipt({ amount: "10000", soId: so.id });
    let a = await clientAccount(ac(), { projectId: fx.p1.id, soId: so.id });
    expect(a).toMatchObject({ clientAdvances: "10000.00", paymentReceived: "10000.00", invoiced: "0.00" });
    // 2. Advance invoice from your accounting software (no delivery yet) — advance applied automatically, not counted again.
    expect((await errorOf(recorded(so.id, { basis: "ADVANCE", invoiceNumber: "ADV-1", taxable: "50000", cgst: "4500", sgst: "4500", total: "59000" }))).message).toMatch(/Choose the payment milestone/);
    expect((await errorOf(recorded(so.id, { basis: "ADVANCE", milestoneId: so.milestones[1]!.id, invoiceNumber: "ADV-1", taxable: "50000", cgst: "4500", sgst: "4500", total: "59000" }))).message).toMatch(/not an advance milestone/);
    const advInv = await recorded(so.id, { basis: "ADVANCE", milestoneId: so.milestones[0]!.id, invoiceNumber: "ADV-1", taxable: "50000", cgst: "4500", sgst: "4500", total: "59000" });
    expect(advInv.advance?.total).toBe("10000.00");
    a = await clientAccount(ac(), { projectId: fx.p1.id, soId: so.id });
    expect(a).toMatchObject({ invoiced: "59000.00", received: "10000.00", clientAdvances: "0.00", paymentReceived: "10000.00", outstandingBilled: "49000.00" });
    // The same milestone cannot be invoiced again.
    expect((await errorOf(recorded(so.id, { basis: "ADVANCE", milestoneId: so.milestones[0]!.id, invoiceNumber: "ADV-2", taxable: "100", total: "100" }))).message).toMatch(/at most ₹0.00/);

    // 3. Deliver everything; the full-value material invoice would charge the advance twice → refused.
    await issueAndReceive("100");
    const ra = await submittedBill(so.id, true); // ₹1,18,000 claim
    const full = { basis: "RUNNING_BILL", invoiceNumber: "INV-9", taxable: "100000", cgst: "9000", sgst: "9000", total: "118000", raAllocations: [{ raBillId: ra.id, amount: "118000" }] };
    expect((await errorOf(recorded(so.id, full))).message).toMatch(/only ₹59,000.00 can still be invoiced/);
    // adjusts the advance on the invoice (negative other adjustment): accepted, no discrepancy.
    const matInv = await recorded(so.id, { ...full, otherAdjustments: "-59000", total: "59000" });
    expect((await inv(matInv.id)).discrepancyAmount.toString()).toBe("0");

    // 4. One payment across both invoices + a separate full settlement; multiple payments per invoice.
    await receipt({ amount: "30000", soId: so.id, allocations: [{ documentId: advInv.id, amount: "20000" }, { documentId: matInv.id, amount: "10000" }] });
    await receipt({ amount: "29000", soId: so.id, allocations: [{ documentId: advInv.id, amount: "29000" }] });
    expect((await inv(advInv.id)).status).toBe("PAID");
    // Over-allocation refused.
    expect((await errorOf(receipt({ amount: "60000", soId: so.id, allocations: [{ documentId: matInv.id, amount: "60000" }] }))).message).toMatch(/only ₹49,000.00 outstanding/);
    await receipt({ amount: "49000", soId: so.id, allocations: [{ documentId: matInv.id, amount: "49000" }] });
    a = await clientAccount(ac(), { projectId: fx.p1.id, soId: so.id });
    expect(a).toMatchObject({ contractValue: "118000.00", invoiced: "118000.00", recordInvoiced: "118000.00", paymentReceived: "118000.00", received: "118000.00", outstandingBilled: "0.00", clientAdvances: "0.00", unbilled: "0.00", remainingContract: "0.00", runningBillTotal: "118000.00", raNotInvoiced: "0.00" });

    // 5. Reversal: un-allocating a payment returns the money to the advance (nothing lost or double-counted).
    const alloc = await db.paymentAllocation.findFirstOrThrow({ where: { paymentId: adv.id, reversedAt: null } });
    expect((await errorOf(reverseAllocation(fx.actors.admin, alloc.id, "Allocated to the wrong invoice"))).message).toMatch(/Only the Super Admin/);
    await reverseAllocation(fx.actors.superAdmin, alloc.id, "Allocated to the wrong invoice");
    a = await clientAccount(ac(), { projectId: fx.p1.id, soId: so.id });
    expect(a).toMatchObject({ paymentReceived: "118000.00", clientAdvances: "10000.00", outstandingBilled: "10000.00" });
    // 6. Authorised refund of that advance (another person than the recorder).
    await refundClientAdvance(fx.actors.admin, adv.id, { amount: "10000", paymentDate: day(), mode: "UPI", reason: "Returned to client", idempotencyKey: key() });
    a = await clientAccount(ac(), { projectId: fx.p1.id, soId: so.id });
    expect(a).toMatchObject({ clientAdvances: "0.00", paymentReceived: "108000.00", outstandingBilled: "10000.00" });
  });

  it("only the Super Admin cancels a recorded invoice; the bill amount and number are freed", async () => {
    const so = await confirmedSo();
    await issueAndReceive("10");
    const ra = await submittedBill(so.id); // ₹11,800
    const t = await recorded(so.id, { basis: "RUNNING_BILL", invoiceNumber: "C-1", taxable: "10000", cgst: "900", sgst: "900", total: "11800", raAllocations: [{ raBillId: ra.id, amount: "11800" }] });
    const pay = await receipt({ amount: "5000", soId: so.id, allocations: [{ documentId: t.id, amount: "5000" }] });
    expect((await errorOf(cancelInvoiceRecord(fx.actors.admin, t.id, await v("clientInvoice", t.id), "Wrong order"))).message).toMatch(/Only the Super Admin/);
    expect((await errorOf(cancelInvoiceRecord(ac(), t.id, await v("clientInvoice", t.id), "Wrong order"))).message).toMatch(/Only the Super Admin/);
    // A recorded invoice is never cancelled through the legacy invoice action either.
    expect((await errorOf(clientInvoiceAction(fx.actors.admin, t.id, "cancel", { version: await v("clientInvoice", t.id), note: "x" }))).message).toMatch(/invoice page/);
    // The running bill cannot be cancelled while a invoice covers it.
    expect((await errorOf(raBillAction(fx.actors.admin, ra.id, "cancel", { version: await v("raBill", ra.id), note: "x" }))).message).toMatch(/Only the Super Admin/);
    expect((await errorOf(raBillAction(fx.actors.superAdmin, ra.id, "cancel", { version: await v("raBill", ra.id), note: "x" }))).message).toMatch(/invoice covers this bill/);
    expect((await errorOf(cancelInvoiceRecord(fx.actors.superAdmin, t.id, await v("clientInvoice", t.id), "Wrong order"))).message).toMatch(/Payments are allocated/);
    const alloc = await db.paymentAllocation.findFirstOrThrow({ where: { paymentId: pay.id, reversedAt: null } });
    await reverseAllocation(fx.actors.superAdmin, alloc.id, "Invoice recorded wrongly");
    await cancelInvoiceRecord(fx.actors.superAdmin, t.id, await v("clientInvoice", t.id), "Recorded against the wrong order");
    expect((await inv(t.id)).status).toBe("CANCELLED");
    expect((await soRaInvoicing(db, so.id))[0]!.remaining).toBe("11800.00");
    // Same invoice number recorded again correctly; the receipt's money is applied from the advance.
    const again = await recorded(so.id, { basis: "RUNNING_BILL", invoiceNumber: "C-1", taxable: "10000", cgst: "900", sgst: "900", total: "11800", raAllocations: [{ raBillId: ra.id, amount: "11800" }] });
    expect(again.advance?.total).toBe("5000.00");
    const audit = await db.auditLog.findFirst({ where: { entityId: t.id, action: "invoice.record_cancelled" } });
    expect(audit?.actorId).toBe(fx.users.superAdmin.id);
  });

  it("historical WATCON invoices are kept, reported and can be linked to the verified invoice", async () => {
    const so = await confirmedSo();
    await issueAndReceive("10");
    const ra = await submittedBill(so.id); // ₹11,800
    // Legacy period: an invoice generated inside WATCON, issued and part paid.
    await db.orgSettings.update({ where: { organizationId: fx.org.id }, data: { internalInvoicing: true } });
    await acceptRaBillAndInvoice(ac(), ra.id, {});
    const legacy = await db.clientInvoice.findFirstOrThrow({ where: { raBillId: ra.id } });
    await receipt({ amount: "5000", allocations: [{ documentId: legacy.id, amount: "5000" }] });
    await db.orgSettings.update({ where: { organizationId: fx.org.id }, data: { internalInvoicing: false } });

    // Kept as it is — counted once, as legacy invoiced; never treated as a invoice.
    expect(legacy).toMatchObject({ source: "WATCON", externalRef: null });
    const a = await clientAccount(ac(), { projectId: fx.p1.id, soId: so.id });
    expect(a).toMatchObject({ legacyInvoiced: "11800.00", recordInvoiced: "0.00", invoiced: "11800.00", received: "5000.00", raNotInvoiced: "0.00" });
    // The bill is already invoiced (legacy) — recording it again from your accounting software is refused.
    expect((await errorOf(recorded(so.id, { basis: "RUNNING_BILL", invoiceNumber: "L-1", taxable: "10000", cgst: "900", sgst: "900", total: "11800", raAllocations: [{ raBillId: ra.id, amount: "11800" }] }))).message).toMatch(/Link that legacy invoice/);
    // Reported for checking, not guessed.
    let rep = await legacyInvoiceReport(fx.org.id);
    expect(rep.unverified.map((r) => r.id)).toEqual([legacy.id]);
    // Linking needs the proof and an explanation when differs.
    expect((await errorOf(linkLegacyInvoiceToRecord(ac(), legacy.id, { invoiceNumber: "TL-77", invoiceDate: day(), recordTotal: "11800" }, null))).message).toMatch(/Upload the invoice/);
    expect((await errorOf(linkLegacyInvoiceToRecord(ac(), legacy.id, { invoiceNumber: "TL-77", invoiceDate: day(), recordTotal: "11801" }, doc))).message).toMatch(/Explain it in the note/);
    await linkLegacyInvoiceToRecord(ac(), legacy.id, { invoiceNumber: "TL-77", invoiceDate: day(), recordTotal: "11801", note: "rounded up" }, doc);
    const linked = await inv(legacy.id);
    expect(linked).toMatchObject({ source: "WATCON", externalRef: "TL-77", number: legacy.number });
    expect(linked.total.toString()).toBe("11800"); // amounts, payments and allocations untouched
    expect(linked.receivedAmount.toString()).toBe("5000");
    rep = await legacyInvoiceReport(fx.org.id);
    expect(rep.unverified).toHaveLength(0);
    expect(rep.linkedWithDifference.map((r) => r.id)).toEqual([legacy.id]);
    // The verified invoice number cannot be recorded again in the register; a non-Super Admin cannot re-link.
    await issueAndReceive("10");
    const ra2 = await submittedBill(so.id);
    expect((await errorOf(recorded(so.id, { basis: "RUNNING_BILL", invoiceNumber: "tl-77", taxable: "10000", cgst: "900", sgst: "900", total: "11800", raAllocations: [{ raBillId: ra2.id, amount: "11800" }] }))).message).toMatch(/invoice reference of legacy invoice/);
    expect((await errorOf(linkLegacyInvoiceToRecord(ac(), legacy.id, { invoiceNumber: "TL-78", invoiceDate: day(), recordTotal: "11800" }, doc))).message).toMatch(/Only the Super Admin/);
    // A legacy draft can no longer be issued.
    await db.orgSettings.update({ where: { organizationId: fx.org.id }, data: { internalInvoicing: true } });
    await acceptRaBill(fx.roles.pm.actor, ra2.id, {});
    const draft = await createClientInvoice(ac(), { source: "RA", raBillId: ra2.id, invoiceDate: day() });
    await db.orgSettings.update({ where: { organizationId: fx.org.id }, data: { internalInvoicing: false } });
    expect((await errorOf(clientInvoiceAction(ac(), draft.id, "issue", { version: await v("clientInvoice", draft.id) }))).message).toMatch(/does not generate invoices/);
    expect((await legacyInvoiceReport(fx.org.id)).drafts.map((d) => d.id)).toEqual([draft.id]);
  });
});

describe("Supplier accounts on the purchase order; warehouse and office purchases stay out of projects", () => {
  it("PO receipt, supplier invoice, advance and payment — decimal-safe summary; bills never add stock", async () => {
    await coverWithSalesOrder(fx, { projectId: fx.p1.id, items: [{ itemBrandId: fx.ibUltra.id }] });
    const po = await createPo(fx.roles.pu.actor, { projectId: fx.p1.id, partyId: fx.supplier.id, orderDate: day(), lines: [{ itemBrandId: fx.ibUltra.id, quantity: "3", rate: "333.33", gstRate: "18" }] });
    await poAction(fx.actors.admin, po.id, "finalize", { version: await v("purchaseOrder", po.id) });
    expect((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).purpose).toBe("PROJECT");
    await createPayment(ac(), { direction: "OUT", partyId: fx.supplier.id, poId: po.id, projectId: fx.p1.id, paymentDate: day(), mode: "BANK_TRANSFER", amount: "100", idempotencyKey: key() }); // supplier advance
    const pl = await db.poLine.findFirstOrThrow({ where: { poId: po.id } });
    await receiveWithProof(fx.roles.se.actor, { clientKey: key(), poId: po.id, receiptDate: day(), lines: [{ poLineId: pl.id, receivedQty: "1" }] });
    const stock = await db.stockTransaction.count({ where: { organizationId: fx.org.id } });
    const pre = await billPrefillFromPo(ac(), po.id);
    const bill = await createBill(ac(), { poId: po.id, supplierInvoiceNo: "SUP-1", invoiceDate: day(), lines: pre.lines.map((l) => ({ ...l, quantity: "1" })) });
    await billAction(ac(), bill.id, "submit", { version: await v("supplierBill", bill.id) });
    expect(await db.stockTransaction.count({ where: { organizationId: fx.org.id } })).toBe(stock);
    const f = (await getPo(fx.roles.pu.actor, po.id)).financial!;
    // Line 3 × 333.33 + 18% = 1,179.99 (PO total rounded to ₹1,180); 1 of 3 received = 393.33 at the line value — exact paise.
    expect(f).toMatchObject({ poValue: "1180.00", receivedValue: "393.33", pendingValue: "786.66", advance: "100.00", paid: "100.00" });
    const purchases = await projectPurchases(ac(), fx.p1.id);
    expect(purchases.map((p) => p.number)).toEqual([(await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).number]);
  });

  it("warehouse and office purchases are never charged to a project", async () => {
    const wh = await createPo(fx.roles.pu.actor, { projectId: null, partyId: fx.supplier.id, orderDate: day(), lines: [{ itemBrandId: fx.ibUltra.id, quantity: "10", rate: "100", gstRate: "0" }] });
    const off = await createPo(fx.roles.pu.actor, { projectId: null, purpose: "OFFICE", partyId: fx.supplier.id, orderDate: day(), lines: [{ itemBrandId: fx.ibAcc.id, quantity: "2", rate: "500", gstRate: "0" }] });
    for (const id of [wh.id, off.id]) await poAction(fx.actors.admin, id, "finalize", { version: await v("purchaseOrder", id) });
    expect((await db.purchaseOrder.findUniqueOrThrow({ where: { id: wh.id } })).purpose).toBe("WAREHOUSE");
    expect((await db.purchaseOrder.findUniqueOrThrow({ where: { id: off.id } })).purpose).toBe("OFFICE");
    // The database refuses a project purchase without a project, or a project on an office purchase.
    await expect(db.purchaseOrder.update({ where: { id: off.id }, data: { projectId: fx.p1.id } })).rejects.toThrow();
    // Payments for them carry no project.
    await createPayment(ac(), { direction: "OUT", partyId: fx.supplier.id, poId: off.id, paymentDate: day(), mode: "BANK_TRANSFER", amount: "1000", idempotencyKey: key() });
    const d = await projectAccountsDashboard(ac(), fx.p1.id);
    expect(d.supplier).toMatchObject({ poValue: "0.00", supplierBills: "0.00", paymentsMade: "0.00", outstanding: "0.00" });
    expect(await projectPurchases(ac(), fx.p1.id)).toHaveLength(0);
  });
});
