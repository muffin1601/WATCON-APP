import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pdfBytes } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { seedConfirmedSo, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 4 / WP-C — project accounts, ledgers, reports and reconciliation on Firestore (emulator only).
 * One isolated scenario: SO → dispatch → running bills → client receipts → supplier PO / bill / payment, with a
 * warehouse PO that must never be charged to the project. Reconciliation reports problems and never fixes them.
 */
describe.skipIf(!hasEmulators)("Project accounts & reconciliation (emulator)", async () => {
  const acc = await import("@/modules/insights/project-accounts");
  const accounts = await import("@/modules/insights/accounts");
  const reports = await import("@/modules/insights/reports");
  const fin = await import("@/modules/insights/finance");
  const rec = await import("@/modules/sales/invoice-record");
  const bills = await import("@/modules/sales/ra-bill");
  const so_ = await import("@/modules/sales/so-running-bill");
  const quick = await import("@/modules/sales/quick-bill");
  const sbills = await import("@/modules/payables/bills");
  const payments = await import("@/modules/payables/payments");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { enc } = await import("@/lib/firebase/numbers");
  const { nowTs } = await import("@/lib/firebase/store");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;
  let soId: string;
  const key = () => `key-${randomUUID()}`;

  async function seedPo(projectId: string | null, purpose: string) {
    const id = randomUUID();
    const lineId = randomUUID();
    await adminDb().doc(`orgs/${orgId}/purchaseOrders/${id}`).set({
      organizationId: orgId, number: `PO/TEST/${id.slice(0, 4)}`, revision: 0, status: "APPROVED", projectId, partyId: c.supplier.id, purpose, orderDate: "2026-12-01", expectedDate: null, taxMode: "INTRA",
      taxable: enc.money("10000"), total: enc.money("11800"), charges: 0, chargesGstRate: 0, version: 1, createdById: sa.id, createdAt: nowTs(), updatedAt: nowTs(),
      lines: [{ id: lineId, lineNo: 1, itemBrandId: c.ib.cablePolycab, itemId: c.items.cable.id, unit: "Mtr", quantity: enc.qty("100"), rate: enc.rate("100"), discountPct: 0, gstRate: enc.pct("18"), taxable: enc.money("10000"), taxAmount: enc.money("1800"), total: enc.money("11800"), receivedQty: enc.qty("100"), acceptedQty: enc.qty("100"), rejectedQty: 0, returnedQty: 0, billedQty: 0 }],
    });
    return { id, lineId };
  }
  async function supplierBill(p: { id: string; lineId: string }, no: string) {
    const b = await sbills.createBill(sa, { poId: p.id, supplierInvoiceNo: no, invoiceDate: "2026-12-02", lines: [{ poLineId: p.lineId, itemBrandId: c.ib.cablePolycab, description: "Copper cable", quantity: "100", rate: "100", discountPct: "0", gstRate: "18", unit: "Mtr" }] });
    await sbills.billAction(sa, b.id, "submit", { version: 1 });
    return b.id;
  }
  const pay = (over: Record<string, unknown>) => payments.createPayment(sa, { direction: "OUT", partyId: c.supplier.id, paymentDate: "2026-12-03", mode: "BANK_TRANSFER", amount: "0", tdsAmount: "0", idempotencyKey: key(), allocations: [], ...over });
  async function deliver(qty: string) {
    const r = adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`);
    const lines = ((await r.get()).get("lines") as Record<string, unknown>[]).map((l, i) => (i === 0 ? { ...l, deliveredQty: enc.qty(qty) } : l));
    await r.update({ lines });
  }
  async function certified(total: string) {
    await deliver(total);
    const g = await so_.generateSoRunningBill(sa, { soId });
    await bills.raBillAction(sa, g.id, "submit_review", { version: (await bills.getRaBill(sa, g.id)).bill.version });
    await quick.acceptRaBill(sa, g.id, {});
    return g.id;
  }

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    soId = (await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, number: "SO/TEST/0001", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100", rate: "100" }, { itemBrandId: c.ib.pipeFinolex, quantity: "50", rate: "200" }] })).id;
    await adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`).update({ taxable: enc.money("20000"), taxAmount: enc.money("3600"), total: enc.money("23600") });
  });

  it("headline figures, ledgers, reports and an empty reconciliation for a full SO → bills → payments → supplier cycle", async () => {
    const ra1 = await certified("40"); // 4,720
    await certified("70"); // + 3,540 = 8,260 billed
    // Client pays 6,000 (settles RA-1 fully, RA-2 partly) and gives a 1,000 advance (total 7,000 of 8,260).
    await payments.createPayment(sa, { direction: "IN", partyId: c.client.id, projectId: c.projectA.id, soId, paymentDate: "2026-12-04", mode: "BANK_TRANSFER", amount: "7000", tdsAmount: "0", idempotencyKey: key(), allocations: [] });
    // Tally: an ADVANCE invoice (5,000) with no receipt behind it + a running-bill invoice for RA-1.
    const ms = randomUUID();
    await adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`).update({ milestones: [{ id: ms, label: "Advance", trigger: "ADVANCE", sortOrder: 1, amount: enc.money("5000") }] });
    const doc = { fileName: "t.pdf", bytes: pdfBytes("x") };
    const zero = { cgst: "0", sgst: "0", igst: "0", otherAdjustments: "0" };
    await rec.recordInvoiceRecord(sa, { soId, basis: "RUNNING_BILL", invoiceNumber: "TI/1", invoiceDate: "2026-12-05", ...zero, taxable: "4000", cgst: "360", sgst: "360", total: "4720", raAllocations: [{ raBillId: ra1, amount: "4720" }], idempotencyKey: key() }, doc);
    await rec.recordInvoiceRecord(sa, { soId, basis: "ADVANCE", milestoneId: ms, invoiceNumber: "TI/ADV", invoiceDate: "2026-12-05", ...zero, taxable: "5000", total: "5000", idempotencyKey: key() }, doc);

    // Supplier side: a project PO billed 11,800 and paid 4,000; a WAREHOUSE PO billed and paid that must not touch the project.
    const proj = await seedPo(c.projectA.id, "PROJECT");
    const billId = await supplierBill(proj, "SB-1");
    await pay({ poId: proj.id, projectId: c.projectA.id, amount: "4000", allocations: [{ documentId: billId, amount: "4000" }] });
    const wh = await seedPo(null, "WAREHOUSE");
    const whBill = await supplierBill(wh, "SB-WH");
    await pay({ poId: wh.id, projectId: null, amount: "2000", allocations: [{ documentId: whBill, amount: "2000" }] });

    const dash = await acc.projectAccountsDashboard(sa, c.projectA.id);
    const f = (dash as { figures: Record<string, string> }).figures;
    expect(f).toMatchObject({
      salesOrderValue: "23600.00",
      runningBills: "8260.00",
      tallyInvoiceValue: "9720.00",
      clientPaymentsReceived: "7000.00",
      outstandingInvoice: "2720.00", // 9,720 − 7,000: invoices are references, money is the receipt
      unbilled: "15340.00",
      remainingContractPayment: "16600.00",
      supplierPurchases: "11800.00",
      supplierPayments: "4000.00",
      supplierOutstanding: "7800.00",
      advanceInvoicedNotReceived: "0.00",
    });
    // Advance invoice (5,000) is covered by receipts (7,000), so nothing is "not received"; it never added money itself.
    expect(dash.supplier).toMatchObject({ supplierBills: "11800.00", paymentsMade: "4000.00", outstanding: "7800.00" });
    // Warehouse / office PO is excluded from project supplier value.
    expect(dash.supplier.poValue).toBe("11800.00");

    // Summary row + per-project financials agree with the dashboard.
    const summary = await accounts.projectAccountsSummary(sa);
    const row = summary.rows.find((r) => r.project.id === c.projectA.id)!;
    expect(row).toMatchObject({ contractValue: "23600.00", billed: "8260.00", received: "7000.00", supplierBilled: "11800.00", paid: "4000.00", payable: "7800.00", committed: "11800.00" });
    expect(row.receivable).toBe("1260.00"); // RA bills 8,260 − client payments applied 7,000
    expect((await fin.projectFinancials(orgId, [c.projectB.id])).get(c.projectB.id)).toMatchObject({ contractValue: "0.00", billed: "0.00" });

    // Party ledger (client): bills are debits, receipt a credit.
    const ledger = await accounts.partyLedger(sa, { partyId: c.client.id });
    expect(ledger.entries.map((e) => e.type)).toEqual(expect.arrayContaining(["Running bill", "Receipt"]));
    expect(ledger.closing).toBe("1260.00");

    // Transactions include the Tally record as a reference (flow NONE); purchases list only the project PO.
    const txns = await acc.projectTransactions(sa, c.projectA.id);
    expect(txns.find((t) => t.kind.startsWith("Tally invoice"))).toMatchObject({ flow: "NONE" });
    const purchases = await acc.projectPurchases(sa, c.projectA.id);
    expect(purchases.map((p) => p.id)).toEqual([proj.id]);
    expect(purchases[0]!.financial).toMatchObject({ billed: "11800.00", outstanding: "7800.00" });

    // Reports run on Firestore with the same columns; CSV is produced from the rows.
    const rep = await reports.runReport(sa, "payments", {});
    expect(rep.rows.length).toBe(3);
    const rcv = await reports.runReport(sa, "receivables", {});
    expect(rcv.rows.map((r) => r.outstanding)).toEqual(["1260.00"]);
    expect(reports.toCsv(rep.def.columns, rep.rows)).toContain("Receipt");

    // Everything lines up.
    expect(await acc.accountsReconciliation(orgId)).toEqual({ errors: 0, issues: [] });
  });

  it("an advance invoice with no receipt shows as invoiced-not-received on the dashboard", async () => {
    const ms = randomUUID();
    await adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`).update({ milestones: [{ id: ms, label: "Advance", trigger: "ADVANCE", sortOrder: 1, amount: enc.money("5000") }] });
    await rec.recordInvoiceRecord(sa, { soId, basis: "ADVANCE", milestoneId: ms, invoiceNumber: "TI/ADV", invoiceDate: "2026-12-05", cgst: "0", sgst: "0", igst: "0", otherAdjustments: "0", taxable: "5000", total: "5000", idempotencyKey: key() }, { fileName: "t.pdf", bytes: pdfBytes("x") });
    const f = ((await acc.projectAccountsDashboard(sa, c.projectA.id)) as { figures: Record<string, string> }).figures;
    expect(f).toMatchObject({ tallyInvoiceValue: "5000.00", clientPaymentsReceived: "0.00", advanceInvoicedNotReceived: "5000.00", outstandingInvoice: "5000.00" });
  });

  it("reconciliation reports stored-vs-record mismatches and does not fix them", async () => {
    const proj = await seedPo(c.projectA.id, "PROJECT");
    const billId = await supplierBill(proj, "SB-REC");
    await pay({ poId: proj.id, projectId: c.projectA.id, amount: "3000", allocations: [{ documentId: billId, amount: "3000" }] });
    expect((await acc.accountsReconciliation(orgId)).errors).toBe(0);
    // Corrupt the stored counter on purpose.
    await adminDb().doc(`orgs/${orgId}/supplierBills/${billId}`).update({ paidAmount: enc.money("9999") });
    const r = await acc.accountsReconciliation(orgId);
    expect(r.errors).toBe(1);
    expect(r.issues[0]).toMatchObject({ code: "bill_paid" });
    expect(r.issues[0]!.detail).toMatch(/stored paid 9999\.00, allocations 3000\.00/);
    // Reading again changes nothing.
    expect((await adminDb().doc(`orgs/${orgId}/supplierBills/${billId}`).get()).get("paidAmount")).toBe(enc.money("9999"));
    expect((await acc.accountsReconciliation(orgId)).errors).toBe(1);
  });

  it("project visibility: a member who cannot see the project gets no accounts", async () => {
    const { memberSession } = await import("./fixtures");
    const outsider = await memberSession(sa, "USER");
    await expect(acc.projectAccountsDashboard(outsider.user, c.projectA.id)).rejects.toThrow();
  });
});
