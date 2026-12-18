import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pdfBytes, pngBytes } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";
import { balanceOf, seedStock, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 3 end-to-end on the emulator, through the same public services the pages and actions call:
 * Confirmed Sales Order → Material Planning → Rate Enquiry or Direct PO → Material Receipt with proof
 * → Site Challan → Site Receipt, with competing projects, sufficient stock, warehouse purchasing,
 * excess-purchase rejection, permissions and a final stock reconciliation.
 */
describe.skipIf(!hasEmulators)("Batch 3 workflow (emulator)", async () => {
  const { adminDb } = await import("@/lib/firebase/admin");
  const { systemLocationsFs, ensureSiteLocationFs } = await import("@/modules/commercial/core.fs");
  const sales = await import("@/modules/sales/sales-order");
  const planning = await import("@/modules/planning/service");
  const po = await import("@/modules/procurement/po");
  const rfq = await import("@/modules/procurement/rfq");
  const grn = await import("@/modules/stores/grn");
  const challan = await import("@/modules/stores/challan");
  const siteIssue = await import("@/modules/stores/site-issue");
  const docs = await import("@/modules/documents/attachments");
  const projects = await import("@/modules/projects/service");
  const inventory = await import("@/modules/inventory/service");
  const { inventoryIntegrityReport } = await import("@/modules/inventory/integrity");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;
  let WH: string;

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    WH = (await systemLocationsFs(orgId)).WAREHOUSE;
  });

  const confirmSo = async (projectId: string, lines: { itemBrandId: string; quantity: string }[], by: Actor = sa) => {
    const so = await sales.createSalesOrder(by, { projectId, partyId: c.client.id, orderDate: "2026-12-01", lines: lines.map((l) => ({ ...l, rate: "150", gstRate: "18" })) });
    await sales.salesOrderAction(by, so.id, "submit", { version: (await sales.getSalesOrder(by, so.id)).so.version });
    return so;
  };
  const row = async (projectId: string, itemBrandId: string, by: Actor = sa) => (await planning.getMrp(by, { projectId, view: "all" })).rows.find((r) => r.itemBrandId === itemBrandId)!;
  const poLine = (itemBrandId: string, quantity: string, rate = "100") => ({ itemBrandId, quantity, rate, discountPct: "0", gstRate: "18" });
  const finalize = async (by: Actor, id: string) => po.poAction(by, id, "finalize", { version: (await po.getPo(by, id)).po.version });
  /** Proof through the real upload service (access check via the receipt's resolver). */
  const upload = (by: Actor, entityId: string, category: string, bytes: Uint8Array, name: string) => docs.uploadAttachment(by, { entityType: "grn", entityId, category: category as never, fileName: name, bytes });
  const receiptVersion = async (id: string) => (await grn.getGrn(sa, id)).grn.version;

  it("full chain for two competing projects: SO → planning → RFQ / direct PO → receipt with proof → challan → site receipt", async () => {
    // 30 m of cable already in the warehouse.
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "30" });

    // Two projects need the same cable. A's confirmed SO reserves 25 automatically; B gets only the 5 left.
    const soA = await confirmSo(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "25" }]);
    const soB = await confirmSo(c.projectB.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "20" }, { itemBrandId: c.ib.pipeFinolex, quantity: "10" }]);
    expect(await balanceOf(orgId, c.ib.cablePolycab, WH)).toMatchObject({ onHand: "30", reserved: "30", reservedBy: { [c.projectA.id]: "25", [c.projectB.id]: "5" } });

    // Planning: A is covered by existing stock (nothing to buy); B must buy 15 cable + 10 pipe.
    const a = await row(c.projectA.id, c.ib.cablePolycab);
    expect(a).toMatchObject({ requiredQty: "25", projectReserved: "25", toOrder: "0" });
    const b = await row(c.projectB.id, c.ib.cablePolycab);
    expect(b).toMatchObject({ requiredQty: "20", projectReserved: "5", reservedForOthers: "25", toOrder: "15" });

    // Excess purchase rejected; item not on the SO rejected.
    await expect(po.createPo(sa, { projectId: c.projectB.id, partyId: c.supplier.id, orderDate: "2026-12-01", lines: [poLine(c.ib.cablePolycab, "16")] })).rejects.toThrow(/only 15 needs to be bought/);
    await expect(po.createPo(sa, { projectId: c.projectA.id, partyId: c.supplier.id, orderDate: "2026-12-01", lines: [poLine(c.ib.cablePolycab, "1")] })).rejects.toThrow(/only 0 needs to be bought/);
    await expect(po.createPo(sa, { projectId: c.projectB.id, partyId: c.supplier.id, orderDate: "2026-12-01", lines: [poLine(c.ib.cableFinolex, "1")] })).rejects.toThrow(/brand is not allowed on the Sales Order\. Allowed: Polycab/);

    // Rate-enquiry path for the pipe: RFQ → quotation → PO (allocation moves, never doubles).
    const pipeReq = (await row(c.projectB.id, c.ib.pipeFinolex)).requirementId!;
    const enquiry = await rfq.createRfq(sa, { projectId: c.projectB.id, title: "Pipe for B", supplierIds: [c.supplier2.id], lines: [{ itemId: c.items.pipe.id, itemBrandId: c.ib.pipeFinolex, quantity: "10", requirementId: pipeReq }] });
    expect((await row(c.projectB.id, c.ib.pipeFinolex)).toOrder).toBe("0");
    const rfqLine = (await rfq.getRfq(sa, enquiry.id)).rfq.lines[0]!;
    await rfq.recordQuotation(sa, { rfqId: enquiry.id, partyId: c.supplier2.id, quoteDate: "2026-12-02", lines: [{ rfqLineId: rfqLine.id, itemBrandId: c.ib.pipeFinolex, quantity: "10", rate: "40", gstRate: "18" }] });
    const quote = (await rfq.getRfq(sa, enquiry.id)).rfq.quotations[0]!;
    const pipePo = await rfq.convertQuotationToPo(sa, { quotationId: quote.id, lines: [{ quotationLineId: quote.lines[0]!.id, quantity: "10" }] });
    expect((await row(c.projectB.id, c.ib.pipeFinolex)).toOrder).toBe("0");

    // Direct PO path for the cable, by an ordinary employee (one-step finalize, no approver).
    const buyer = await memberSession(sa, "ADMIN");
    await projects.updateProject(sa, c.projectB.id, { name: "Bridge B", siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "ACTIVE", memberIds: [buyer.id] });
    const cablePo = await po.createPo(buyer.user, { projectId: c.projectB.id, partyId: c.supplier.id, orderDate: "2026-12-01", lines: [poLine(c.ib.cablePolycab, "15", "92.5")] });
    await finalize(buyer.user, cablePo.id);
    expect((await po.getPo(sa, cablePo.id)).po.status).toBe("APPROVED");
    // Incoming PO reduces the shortage to zero; a second PO is refused.
    expect(await row(c.projectB.id, c.ib.cablePolycab)).toMatchObject({ incoming: "15", toOrder: "0" });
    await expect(po.createPo(sa, { projectId: c.projectB.id, partyId: c.supplier.id, orderDate: "2026-12-01", lines: [poLine(c.ib.cablePolycab, "1")] })).rejects.toThrow(/only 0 needs to be bought/);
    // Finalized PO: only the Super Admin may amend / cancel.
    await expect(po.poAction(buyer.user, cablePo.id, "cancel", { version: (await po.getPo(sa, cablePo.id)).po.version, note: "x" })).rejects.toThrow(/Only the Super Admin/);

    // Material receipt at B's site: proof mandatory; partial receipts; over-receipt refused.
    const pl = (await po.getPo(sa, cablePo.id)).po.lines[0]!;
    const g1 = await grn.createGrn(buyer.user, { clientKey: randomUUID(), poId: cablePo.id, receiptDate: "2026-12-01", supplierChallanNo: "SC-1", lines: [{ poLineId: pl.id, receivedQty: "10" }] });
    await expect(grn.grnAction(buyer.user, g1.id, "submit", { version: await receiptVersion(g1.id) })).rejects.toThrow(/mandatory proof/);
    await upload(buyer.user, g1.id, "MATERIAL_PHOTO", pngBytes("cable"), "cable.png");
    await expect(grn.grnAction(buyer.user, g1.id, "submit", { version: await receiptVersion(g1.id) })).rejects.toThrow(/mandatory proof/);
    await upload(buyer.user, g1.id, "DELIVERY_CHALLAN", pdfBytes("sc-1"), "challan.pdf");
    await grn.grnAction(buyer.user, g1.id, "submit", { version: await receiptVersion(g1.id) });
    const siteB = await ensureSiteLocationFs(orgId, c.projectB.id);
    expect((await balanceOf(orgId, c.ib.cablePolycab, siteB)).onHand).toBe("10");
    expect((await po.getPo(sa, cablePo.id)).po.status).toBe("PARTIALLY_RECEIVED");
    const g2 = await grn.createGrn(buyer.user, { clientKey: randomUUID(), poId: cablePo.id, receiptDate: "2026-12-01", lines: [{ poLineId: pl.id, receivedQty: "6" }] });
    await upload(buyer.user, g2.id, "MATERIAL_PHOTO", pngBytes("c2"), "c2.png");
    await upload(buyer.user, g2.id, "SUPPLIER_INVOICE", pdfBytes("inv"), "inv.pdf");
    await expect(grn.grnAction(buyer.user, g2.id, "submit", { version: await receiptVersion(g2.id) })).rejects.toThrow(/exceed the ordered quantity/);
    // Receipt reversal is Super Admin only.
    await expect(grn.grnAction(buyer.user, g1.id, "reverse", { version: await receiptVersion(g1.id), note: "x" })).rejects.toThrow(/Only the Super Admin/);

    // Site challan for A from the warehouse: consumes A's own reservation, never B's.
    await expect(siteIssue.issueMaterialToSite(sa, { projectId: c.projectA.id, fromLocationId: WH, clientKey: randomUUID(), issueNow: true, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "26" }] })).rejects.toThrow(/only 25 is still authorised/);
    const issued = await siteIssue.issueMaterialToSite(sa, { projectId: c.projectA.id, fromLocationId: WH, clientKey: randomUUID(), issueNow: true, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "25" }] });
    expect(issued.status).toBe("DISPATCHED");
    expect(await balanceOf(orgId, c.ib.cablePolycab, WH)).toMatchObject({ onHand: "5", reserved: "5", reservedBy: { [c.projectB.id]: "5" } });

    // Site receipt at A: delivery proof mandatory; partial receipts.
    const cl = (await challan.getChallan(sa, issued.id)).challan.lines[0]!;
    const s1 = await grn.createGrn(sa, { clientKey: randomUUID(), challanId: issued.id, receiptDate: "2026-12-01", lines: [{ challanLineId: cl.id, receivedQty: "20" }] });
    await upload(sa, s1.id, "MATERIAL_PHOTO", pngBytes("a1"), "a1.png");
    await expect(grn.grnAction(sa, s1.id, "submit", { version: await receiptVersion(s1.id) })).rejects.toThrow(/mandatory proof/);
    await upload(sa, s1.id, "SIGNED_CHALLAN", pdfBytes("signed"), "signed.pdf");
    await grn.grnAction(sa, s1.id, "submit", { version: await receiptVersion(s1.id) });
    const s2 = await grn.createGrn(sa, { clientKey: randomUUID(), challanId: issued.id, receiptDate: "2026-12-01", lines: [{ challanLineId: cl.id, receivedQty: "5" }] });
    await upload(sa, s2.id, "MATERIAL_PHOTO", pngBytes("a2"), "a2.png");
    await upload(sa, s2.id, "SIGNED_CHALLAN", pdfBytes("signed2"), "signed2.pdf");
    await grn.grnAction(sa, s2.id, "submit", { version: await receiptVersion(s2.id) });
    const siteA = await ensureSiteLocationFs(orgId, c.projectA.id);
    expect((await balanceOf(orgId, c.ib.cablePolycab, siteA)).onHand).toBe("25");
    expect((await challan.getChallan(sa, issued.id)).challan.status).toBe("RECEIVED");

    // A's SO is fully delivered; planning shows it fulfilled.
    expect((await sales.getSalesOrder(sa, soA.id)).so.status).toBe("FULFILLED");
    expect(await row(c.projectA.id, c.ib.cablePolycab)).toMatchObject({ toOrder: "0", status: "FULLY_RECEIVED" });
    expect((await sales.getSalesOrder(sa, soB.id)).so.status).toBe("PARTIALLY_FULFILLED");

    // Data Batch 4 relies on: PO line accepted qty and rate, receipt unit cost, movement cost, SO delivered.
    const poDoc = (await adminDb().doc(`orgs/${orgId}/purchaseOrders/${cablePo.id}`).get()).data()!;
    expect(poDoc.lines[0]).toMatchObject({ quantity: 15000, acceptedQty: 10000, receivedQty: 10000, rate: 925000, requirementId: (await row(c.projectB.id, c.ib.cablePolycab)).requirementId });
    const receipt = (await adminDb().doc(`orgs/${orgId}/grns/${g1.id}`).get()).data()!;
    expect(receipt).toMatchObject({ poId: cablePo.id, projectId: c.projectB.id, status: "POSTED" });
    expect(receipt.lines[0]).toMatchObject({ poLineId: pl.id, acceptedQty: 10000, unitCost: 925000 });
    const move = (await adminDb().collection(`orgs/${orgId}/stockMovements`).where("sourceId", "==", g1.id).get()).docs[0]!.data();
    expect(move).toMatchObject({ type: "RECEIPT", quantity: 10000, unitCost: 925000, projectId: c.projectB.id, locationId: siteB });
    const soDoc = (await adminDb().doc(`orgs/${orgId}/salesOrders/${soA.id}`).get()).data()!;
    expect(soDoc.lines[0]).toMatchObject({ quantity: 25000, deliveredQty: 25000, rate: 1500000 });
    expect(pipePo.id).toBeTruthy();

    // Stock reconciliation: ledger = balances = company totals = reservations.
    const report = await inventoryIntegrityReport(orgId);
    expect(report.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("warehouse and office purchasing stay separate from projects; concurrency cannot over-order", async () => {
    await confirmSo(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }]);
    // Warehouse PO: no project, delivered to the main warehouse, never touches the project's shortage.
    const wh = await po.createPo(sa, { projectId: null, purpose: "WAREHOUSE", partyId: c.supplier.id, orderDate: "2026-12-01", lines: [poLine(c.ib.pipeFinolex, "50")] });
    expect((await po.getPo(sa, wh.id)).po).toMatchObject({ projectId: null, purpose: "WAREHOUSE", deliveryLocationId: WH });
    const office = await po.createPo(sa, { projectId: null, purpose: "OFFICE", partyId: c.supplier.id, orderDate: "2026-12-01", lines: [poLine(c.ib.pipeFinolex, "2")] });
    expect((await po.getPo(sa, office.id)).po.purpose).toBe("OFFICE");
    expect((await row(c.projectA.id, c.ib.cablePolycab)).toOrder).toBe("10");
    // Four employees race to buy the same 10 m shortage (6 m each): only one PO can exist.
    const race = await Promise.allSettled(Array.from({ length: 4 }, () => po.createPo(sa, { projectId: c.projectA.id, partyId: c.supplier.id, orderDate: "2026-12-01", lines: [poLine(c.ib.cablePolycab, "6")] })));
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await row(c.projectA.id, c.ib.cablePolycab)).toOrder).toBe("4");
    // Two receipts of the same PO line racing: posting the same delivery twice is impossible.
    const p = race.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ id: string }>;
    await finalize(sa, p.value.id);
    const line = (await po.getPo(sa, p.value.id)).po.lines[0]!;
    const make = async () => {
      const g = await grn.createGrn(sa, { clientKey: randomUUID(), poId: p.value.id, receiptDate: "2026-12-01", lines: [{ poLineId: line.id, receivedQty: "6" }] });
      await upload(sa, g.id, "MATERIAL_PHOTO", pngBytes(g.id), "p.png");
      await upload(sa, g.id, "DELIVERY_CHALLAN", pdfBytes(g.id), "c.pdf");
      return g;
    };
    const [x, y] = [await make(), await make()];
    const posts = await Promise.allSettled([grn.grnAction(sa, x.id, "submit", { version: await receiptVersion(x.id) }), grn.grnAction(sa, y.id, "submit", { version: await receiptVersion(y.id) })]);
    expect(posts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const siteA = await ensureSiteLocationFs(orgId, c.projectA.id);
    expect((await balanceOf(orgId, c.ib.cablePolycab, siteA)).onHand).toBe("6");
    expect((await inventoryIntegrityReport(orgId)).issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("only the owner adjusts stock manually; ordinary employees finalize daily documents", async () => {
    const emp = await memberSession(sa, "ADMIN");
    const input = { itemBrandId: c.ib.cablePolycab, type: "INWARD", quantity: "5", txnDate: new Date().toISOString().slice(0, 10), reason: "Found in store", idempotencyKey: randomUUID() };
    const evidence = { fileName: "count.png", bytes: pngBytes("count") };
    await expect(inventory.postStockMovement(emp.user, input, evidence)).rejects.toThrow(/permission/i);
    await expect(inventory.postStockMovement(sa, input, null)).rejects.toThrow(/evidence/i);
    const first = await inventory.postStockMovement(sa, input, evidence);
    const again = await inventory.postStockMovement(sa, input, evidence);
    expect(again.duplicate).toBe(true);
    expect(again.txn.id).toBe(first.txn.id);
    expect((await balanceOf(orgId, c.ib.cablePolycab, WH)).onHand).toBe("5");
    // A non-Super-Admin can confirm an SO in one step but not close / cancel it.
    await projects.updateProject(sa, c.projectA.id, { name: "Tower A", siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "ACTIVE", memberIds: [emp.id] });
    const so = await confirmSo(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "5" }], emp.user);
    const cur = await sales.getSalesOrder(emp.user, so.id);
    expect(cur.so.status).toBe("APPROVED");
    await expect(sales.salesOrderAction(emp.user, so.id, "close", { version: cur.so.version, note: "done" })).rejects.toThrow(/Only the Super Admin/);
    await expect(sales.salesOrderAction(emp.user, so.id, "cancel", { version: cur.so.version, note: "done" })).rejects.toThrow(/Only the Super Admin/);
  });
});
