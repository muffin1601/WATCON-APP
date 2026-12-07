import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pdfBytes, pngBytes } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { seedStock, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 4 end-to-end on the emulator with REAL stock: Sales Order → stock → site challan (dispatch) → running bill
 * → client receipts → Tally invoice record → supplier PO / bill / payment → stock + financial reconciliation.
 * Isolated: every test starts from a fresh install.
 */
describe.skipIf(!hasEmulators)("Batch 4 billing workflow reconciliation (emulator)", async () => {
  const { systemLocationsFs } = await import("@/modules/commercial/core.fs");
  const sales = await import("@/modules/sales/sales-order");
  const siteIssue = await import("@/modules/stores/site-issue");
  const challan = await import("@/modules/stores/challan");
  const grn = await import("@/modules/stores/grn");
  const docs = await import("@/modules/documents/attachments");
  const so_ = await import("@/modules/sales/so-running-bill");
  const bills = await import("@/modules/sales/ra-bill");
  const quick = await import("@/modules/sales/quick-bill");
  const rec = await import("@/modules/sales/invoice-record");
  const account = await import("@/modules/sales/client-account");
  const payments = await import("@/modules/payables/payments");
  const acc = await import("@/modules/insights/project-accounts");
  const { inventoryIntegrityReport } = await import("@/modules/inventory/integrity");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;
  let WH: string;
  let soId: string;

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    WH = (await systemLocationsFs(orgId)).WAREHOUSE;
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "100" });
    // 100 m @ ₹150 + 18% GST = ₹17,700 contract.
    const so = await sales.createSalesOrder(sa, { projectId: c.projectA.id, partyId: c.client.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100", rate: "150", gstRate: "18" }] });
    await sales.salesOrderAction(sa, so.id, "submit", { version: (await sales.getSalesOrder(sa, so.id)).so.version });
    soId = so.id;
  });

  const dispatch = (qty: string) => siteIssue.issueMaterialToSite(sa, { projectId: c.projectA.id, fromLocationId: WH, clientKey: randomUUID(), issueNow: true, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: qty }] });
  const receive = async (challanId: string, qty: string) => {
    const cl = (await challan.getChallan(sa, challanId)).challan.lines[0]!;
    const g = await grn.createGrn(sa, { clientKey: randomUUID(), challanId, receiptDate: "2026-12-02", lines: [{ challanLineId: cl.id, receivedQty: qty }] });
    await docs.uploadAttachment(sa, { entityType: "grn", entityId: g.id, category: "MATERIAL_PHOTO" as never, fileName: "p.png", bytes: pngBytes(g.id) });
    await docs.uploadAttachment(sa, { entityType: "grn", entityId: g.id, category: "SIGNED_CHALLAN" as never, fileName: "s.pdf", bytes: pdfBytes(g.id) });
    await grn.grnAction(sa, g.id, "submit", { version: (await grn.getGrn(sa, g.id)).grn.version });
  };
  const certifiedBill = async () => {
    const g = await so_.generateSoRunningBill(sa, { soId });
    await bills.raBillAction(sa, g.id, "submit_review", { version: (await bills.getRaBill(sa, g.id)).bill.version });
    await quick.acceptRaBill(sa, g.id, {});
    return g.id;
  };
  const receipt = (amount: string) => payments.createPayment(sa, { direction: "IN", partyId: c.client.id, projectId: c.projectA.id, soId, paymentDate: "2026-12-04", mode: "BANK_TRANSFER", amount, tdsAmount: "0", idempotencyKey: randomUUID(), allocations: [] });

  it("stock → cumulative bills → payments → Tally → supplier: every summary reconciles", async () => {
    // Dispatch 40 m, site confirms 30 m (10 m still in transit). Billing is on dispatched material (40 × 150 + GST = 7,080).
    const ch1 = await dispatch("40");
    await receive(ch1.id, "30");
    let acct = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(acct).toMatchObject({ contractValue: "17700.00", dispatchedValue: "7080.00", receivedAtSiteValue: "5310.00", runningBillValue: "0.00", unbilled: "17700.00", paymentReceived: "0.00", remainingContract: "17700.00" });

    const ra1 = await certifiedBill();
    expect((await bills.getRaBill(sa, ra1)).bill).toMatchObject({ netPayable: "7080.00" });

    // Client pays 3,000 (partial) → RA-1 part paid; outstanding 4,080.
    await receipt("3000");
    acct = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(acct).toMatchObject({ received: "3000.00", outstandingBilled: "4080.00", clientAdvances: "0.00", paymentReceived: "3000.00", remainingContract: "14700.00", runningBillTotal: "7080.00", unbilled: "10620.00" });

    // Second dispatch of 20 m: the second bill bills ONLY the new 20 m; the unpaid RA-1 stays visible, never re-charged.
    const ch2 = await dispatch("20");
    await receive(ch2.id, "20");
    const ra2 = await certifiedBill();
    const second = await bills.getRaBill(sa, ra2);
    expect(second.bill).toMatchObject({ netPayable: "3540.00", previousOutstanding: "4080.00", previousValue: "6000.00" });

    // Full settlement: 3,540 + 4,080 = 7,620 settles both bills; an extra 1,000 is the advance.
    await receipt("8620");
    acct = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(acct).toMatchObject({ received: "10620.00", outstandingBilled: "0.00", clientAdvances: "1000.00", paymentReceived: "11620.00", remainingContract: "6080.00" });
    expect((await bills.getRaBill(sa, ra1)).bill.status).toBe("PAID");
    expect((await bills.getRaBill(sa, ra2)).bill.status).toBe("PAID");

    // Tally invoice (reference only): recording it changes no payment figure.
    await rec.recordInvoiceRecord(sa, { soId, basis: "RUNNING_BILL", invoiceNumber: "WAT/26/001", invoiceDate: "2026-12-05", taxable: "9000", cgst: "810", sgst: "810", igst: "0", otherAdjustments: "0", total: "10620", raAllocations: [{ raBillId: ra1, amount: "7080" }, { raBillId: ra2, amount: "3540" }], idempotencyKey: randomUUID() }, { fileName: "t.pdf", bytes: pdfBytes("tally") });
    await expect(rec.recordInvoiceRecord(sa, { soId, basis: "OTHER", invoiceNumber: "wat/26/001", invoiceDate: "2026-12-05", taxable: "100", cgst: "0", sgst: "0", igst: "0", otherAdjustments: "0", total: "100", reconciliationNote: "x", idempotencyKey: randomUUID() }, { fileName: "t.pdf", bytes: pdfBytes("dup") })).rejects.toThrow(/already/i);
    const after = await account.clientAccount(sa, { projectId: c.projectA.id, soId });
    expect(after).toMatchObject({ paymentReceived: "11620.00", clientAdvances: "1000.00", outstandingBilled: "0.00" });

    // Identities that must always hold (each rupee counted once).
    expect(after.paymentReceived).toBe((Number(after.received) + Number(after.clientAdvances)).toFixed(2));
    expect(after.remainingContract).toBe((Number(after.contractValue) - Number(after.paymentReceived)).toFixed(2));
    expect(after.unbilled).toBe((Number(after.contractValue) - Number(after.runningBillTotal)).toFixed(2));

    // Stock reconciles: warehouse 40 left, site holds 50, nothing in transit once ch1 is closed out below.
    const report = await inventoryIntegrityReport(orgId);
    expect(report.errors).toBe(0);
    // Money reconciles: stored paid / allocated totals match the allocation records.
    expect(await acc.accountsReconciliation(orgId)).toEqual({ errors: 0, issues: [] });
    // Project accounts dashboard agrees with the client account.
    const dash = (await acc.projectAccountsDashboard(sa, c.projectA.id)) as unknown as { figures: Record<string, string> };
    expect(dash.figures).toMatchObject({ salesOrderValue: "17700.00", runningBills: "10620.00", clientPaymentsReceived: "11620.00", tallyInvoiceValue: "10620.00", remainingContractPayment: "6080.00" });

    // Project workspace: billing tabs list the documents, the order flow and command centre read Firestore.
    const ws = await import("@/modules/insights/workspace");
    const counts = await ws.projectDocCounts(sa, c.projectA.id);
    expect(counts.rabill?.total).toBe(2);
    expect(counts.receipt?.total).toBe(2);
    const tab = await ws.listProjectDocs(sa, c.projectA.id, "receipt", {});
    expect(tab.rows.map((r) => r.amount).sort()).toEqual(["3000.00", "8620.00"]);
    const flow = await ws.projectOrderFlow(sa, c.projectA.id);
    expect(flow.find((f) => f.key === "billing")?.state).toBe("done");
    expect(flow.find((f) => f.key === "payments")?.state).toBe("done");
    const cc = await ws.projectCommandCenter(sa, c.projectA.id);
    expect(cc.financials?.billed).toBe("10620.00");
  });
});
