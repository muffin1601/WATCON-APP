import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pdfBytes } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { balanceOf, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Direct supply: the supplier ships straight to the client's site on WATCON's client challan. Dispatch posts the
 * receipt against the PO (for supplier-bill matching) and the delivery to the client (for running bills) in one
 * transaction; the material passes through the "Direct supply" location and never shows in a store.
 */
describe.skipIf(!hasEmulators)("Direct supply challans (emulator)", async () => {
  const sales = await import("@/modules/sales/sales-order");
  const challans = await import("@/modules/stores/challan");
  const grn = await import("@/modules/stores/grn");
  const bills = await import("@/modules/payables/bills");
  const docs = await import("@/modules/documents/attachments");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { enc } = await import("@/lib/firebase/numbers");
  const { nowTs } = await import("@/lib/firebase/store");
  const { systemLocationsFs } = await import("@/modules/commercial/core.fs");
  const { buildPdfModel } = await import("@/modules/documents/pdf-models");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
  });

  /** Approved PO for project A: 10 m cable @ ₹100 + 18% GST, nothing received yet. */
  async function seedPo(qty = "10") {
    const id = randomUUID();
    const lineId = randomUUID();
    const taxable = Number(qty) * 100;
    await adminDb().doc(`orgs/${orgId}/purchaseOrders/${id}`).set({
      organizationId: orgId, number: `PO/TEST/${id.slice(0, 4)}`, revision: 0, status: "APPROVED", projectId: c.projectA.id, partyId: c.supplier.id, purpose: "PROJECT", orderDate: "2026-12-01", expectedDate: null, taxMode: "INTRA",
      taxable: enc.money(String(taxable)), total: enc.money((taxable * 1.18).toFixed(2)), charges: 0, chargesGstRate: 0, version: 1, createdById: sa.id, createdAt: nowTs(), updatedAt: nowTs(),
      lines: [{ id: lineId, lineNo: 1, itemBrandId: c.ib.cablePolycab, itemId: c.items.cable.id, unit: "Mtr", quantity: enc.qty(qty), rate: enc.rate("100"), discountPct: 0, gstRate: enc.pct("18"), taxable: enc.money(String(taxable)), taxAmount: enc.money((taxable * 0.18).toFixed(2)), total: enc.money((taxable * 1.18).toFixed(2)), receivedQty: 0, acceptedQty: 0, rejectedQty: 0, returnedQty: 0, billedQty: 0 }],
    });
    return { id, lineId };
  }
  const confirmedSo = async (qty: string) => {
    const so = await sales.createSalesOrder(sa, { projectId: c.projectA.id, partyId: c.client.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: qty, rate: "150", gstRate: "18" }] });
    await sales.salesOrderAction(sa, so.id, "submit", { version: (await sales.getSalesOrder(sa, so.id)).so.version });
    return so;
  };
  const upload = (challanId: string, category: string, name: string) => docs.uploadAttachment(sa, { entityType: "challan", entityId: challanId, category: category as never, fileName: name, bytes: pdfBytes(name) });
  const version = async (id: string) => (await challans.getChallan(sa, id)).challan.version;
  const input = (soId: string, poId: string, qty: string) => ({ type: "CLIENT_DELIVERY", direct: true, projectId: c.projectA.id, partyId: c.client.id, soId, poId, dispatchDate: "2026-12-02", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: qty }] });

  it("dispatch posts the PO receipt and the client delivery together; supplier bill matches; receipt cannot be reversed alone", async () => {
    const so = await confirmedSo("10");
    const po = await seedPo("10");
    const { DIRECT } = await systemLocationsFs(orgId);

    // More than the PO still has to supply is refused when the challan is made.
    await expect(challans.createChallan(sa, input(so.id, po.id, "11"))).rejects.toThrow(/only 10 is still to be received/);
    const dc = await challans.createChallan(sa, input(so.id, po.id, "6"));
    let ch = await challans.getChallan(sa, dc.id);
    expect(ch.challan).toMatchObject({ direct: true, fromLocationId: DIRECT, supplier: { id: c.supplier.id }, status: "DRAFT" });
    expect(ch.challan.lines[0]!.poLineId).toBe(po.lineId);
    expect(ch.supplierProofMissing).toBe(true);
    expect(ch.can.dispatch).toBe(false);

    // Dispatch needs the supplier's delivery challan / invoice on the challan.
    await expect(challans.challanAction(sa, dc.id, "dispatch", { version: await version(dc.id) })).rejects.toThrow(/supplier's delivery challan or invoice/);
    await upload(dc.id, "DELIVERY_CHALLAN", "supplier-dc.pdf");
    await challans.challanAction(sa, dc.id, "dispatch", { version: await version(dc.id) });

    ch = await challans.getChallan(sa, dc.id);
    expect(ch.challan.status).toBe("DISPATCHED");
    expect(ch.challan.directGrn?.number).toMatch(/GRN|\//);
    // Receipt posted against the PO, linked to the challan.
    const receipt = (await grn.getGrn(sa, ch.challan.directGrn!.id)).grn;
    expect(receipt).toMatchObject({ status: "POSTED", directChallan: { id: dc.id } });
    expect(receipt.lines[0]).toMatchObject({ acceptedQty: "6", receivedQty: "6", poLineId: po.lineId });
    const poDoc = (await adminDb().doc(`orgs/${orgId}/purchaseOrders/${po.id}`).get()).data()!;
    expect([poDoc.lines[0].acceptedQty, poDoc.status]).toEqual([enc.qty("6"), "PARTIALLY_RECEIVED"]);
    // Material never sits in a store: the Direct supply balance is back to zero.
    expect((await balanceOf(orgId, c.ib.cablePolycab, DIRECT)).onHand).toBe("0");
    // The client delivery counts on the sales order (picked up by the next running bill).
    expect((await sales.getSalesOrder(sa, so.id)).so.lines[0]!.deliveredQty).toBe("6");

    // Delivery confirmation needs the CLIENT's signed challan: the supplier's challan does not count for it.
    expect((await challans.getChallan(sa, dc.id)).podMissing).toBe(true);
    await upload(dc.id, "SIGNED_CHALLAN", "client-signed.pdf");
    await challans.challanAction(sa, dc.id, "deliver", { version: await version(dc.id), receiverName: "Site engineer" });
    expect((await challans.getChallan(sa, dc.id)).challan.status).toBe("DELIVERED");

    // The supplier's bill for the 6 m matches the receipt (3-way) and is approved.
    const bill = await bills.createBill(sa, { poId: po.id, supplierInvoiceNo: "SUP-INV-1", invoiceDate: "2026-12-02", lines: [{ poLineId: po.lineId, itemBrandId: c.ib.cablePolycab, description: "Cable", quantity: "6", rate: "100", discountPct: "0", gstRate: "18", unit: "Mtr" }] });
    const decided = (await bills.billAction(sa, bill.id, "submit", { version: 1 })) as { approved: boolean };
    expect(decided.approved).toBe(true);

    // The automatic receipt is never reversed on its own.
    await expect(grn.grnAction(sa, receipt.id, "reverse", { version: receipt.version, note: "wrong" })).rejects.toThrow(/direct-supply challan|Supplier bills are matched/);

    const pdf = await buildPdfModel(sa, "challan", dc.id);
    expect(pdf.panels[0]).toMatchObject({ title: "Dispatch from (direct supply)", heading: "Steel Supply" });
  });

  it("a direct challan cannot deliver more than the sales order still needs, and needs the supplier's PO", async () => {
    const so = await confirmedSo("4");
    const po = await seedPo("10");
    await expect(challans.createChallan(sa, { ...input(so.id, po.id, "2"), poId: null })).rejects.toThrow(/supplier's purchase order/);
    const dc = await challans.createChallan(sa, input(so.id, po.id, "5"));
    await upload(dc.id, "SUPPLIER_INVOICE", "invoice.pdf");
    await expect(challans.challanAction(sa, dc.id, "dispatch", { version: await version(dc.id) })).rejects.toThrow(/exceeds the sales-order quantity/);
    // Nothing moved: the PO is still open for the full quantity.
    const poDoc = (await adminDb().doc(`orgs/${orgId}/purchaseOrders/${po.id}`).get()).data()!;
    expect(poDoc.lines[0].acceptedQty).toBe(0);
  });
});
