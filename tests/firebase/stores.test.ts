import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators, pdfBytes, pngBytes } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";
import { balanceOf, seedConfirmedSo, seedStock, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 3 — receiving & stores on Firestore (emulator only), through the public services:
 * mandatory proof, partial / concurrent receipts, site challans within the Sales Order, reservations,
 * site receipts with proof, damage to quarantine, discrepancy close, reversals, manual adjustments and
 * the reconciliation report.
 */
describe.skipIf(!hasEmulators)("Firestore stores & inventory (emulator)", async () => {
  const { adminDb } = await import("@/lib/firebase/admin");
  const { storeAttachment, archiveAttachment } = await import("@/lib/firebase/attachments");
  const { ref, nowTs } = await import("@/lib/firebase/store");
  const { COL } = await import("@/lib/firebase/paths");
  const { enc } = await import("@/lib/firebase/numbers");
  const { systemLocationsFs, ensureSiteLocationFs } = await import("@/modules/commercial/core.fs");
  const { projectItemRequirementId } = await import("@/modules/planning/requirements.fs");
  // Project requirements are per item (all its allowed brands).
  const projectRequirementId = (o: string, projectId: string, ib: string) => projectItemRequirementId(o, projectId, ib === c.ib.pipeFinolex ? c.items.pipe.id : c.items.cable.id);
  const grn = await import("@/modules/stores/grn");
  const challan = await import("@/modules/stores/challan");
  const siteIssue = await import("@/modules/stores/site-issue");
  const inventory = await import("@/modules/inventory/service");
  const locations = await import("@/modules/inventory/locations");
  const { stockOverview } = await import("@/modules/inventory/overview");
  const { inventoryIntegrityReport } = await import("@/modules/inventory/integrity");
  const { startOfToday } = await import("@/modules/tasks/rules");
  const today = () => startOfToday().toISOString().slice(0, 10);

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let admin: Actor;
  let orgId: string;
  let c: Commercial;
  let sys: { WAREHOUSE: string; TRANSIT: string; QUARANTINE: string };

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    sys = await systemLocationsFs(orgId);
    const m = await memberSession(sa, "ADMIN");
    admin = m.user;
    // Project documents need project membership (or projects.view_all).
    const projects = await import("@/modules/projects/service");
    for (const [p, name] of [[c.projectA, "Tower A"], [c.projectB, "Bridge B"]] as const) await projects.updateProject(sa, p.id, { name, siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "PLANNING", memberIds: [m.id] });
  });

  /** An approved PO in the Batch 3 document shape (the procurement service is tested separately). */
  async function seedPo(opts: { projectId: string | null; locationId: string; lines: { itemBrandId: string; quantity: string; rate?: string; requirementId?: string | null }[] }) {
    const id = randomUUID();
    const lines = opts.lines.map((l, i) => {
      const q = enc.qty(l.quantity);
      const rate = enc.rate(l.rate ?? "100");
      const taxable = Math.round((q * rate) / 100000);
      return { id: randomUUID(), lineNo: i + 1, itemBrandId: l.itemBrandId, itemId: "x", description: null, hsnCode: null, unit: "Nos", quantity: q, rate, discountPct: 0, gstRate: 1800, taxable, taxAmount: 0, total: taxable, receivedQty: 0, acceptedQty: 0, rejectedQty: 0, returnedQty: 0, billedQty: 0, prLineId: null, quotationLineId: null, requirementId: l.requirementId ?? null };
    });
    const now = nowTs();
    await ref(orgId, COL.purchaseOrders, id).create({ organizationId: orgId, number: `PO/T/${id.slice(0, 4)}`, revision: 0, projectId: opts.projectId, purpose: opts.projectId ? "PROJECT" : "WAREHOUSE", partyId: c.supplier.id, partyName: "Steel Supply", deliveryLocationId: opts.locationId, orderDate: "2026-12-01", expectedDate: null, status: "APPROVED", version: 2, sentAt: null, acknowledgedAt: null, createdById: sa.id, createdAt: now, updatedAt: now, total: 0, lines, itemBrandIds: lines.map((l) => l.itemBrandId), requirementIds: [] });
    return { id, lines };
  }
  const proof = (actor: Actor, entityType: string, entityId: string, category: string, bytes = pngBytes(category)) => storeAttachment(actor, { entityType, entityId, category, fileName: bytes[0] === 0x89 ? `${category}.png` : `${category}.pdf`, bytes });
  const grnInput = (poId: string, lines: { poLineId: string; receivedQty: string; damagedQty?: string; rejectedQty?: string }[], extra: Record<string, unknown> = {}) => ({ clientKey: randomUUID(), poId, receiptDate: "2026-12-01", lines, ...extra });
  const version = async (col: string, id: string) => (await adminDb().doc(`orgs/${orgId}/${col}/${id}`).get()).get("version") as number;

  it("supplier receipt: mandatory proof, partial receipts, over-receipt refused, one posting per receipt", async () => {
    const site = await ensureSiteLocationFs(orgId, c.projectA.id);
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100" }] });
    const po = await seedPo({ projectId: c.projectA.id, locationId: site, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100", requirementId: projectRequirementId(orgId, c.projectA.id, c.ib.cablePolycab) }] });
    const line = po.lines[0]!.id;

    // Submitting a brand-new receipt is refused (proof is uploaded to the saved draft).
    await expect(grn.createGrn(admin, grnInput(po.id, [{ poLineId: line, receivedQty: "40" }], { submit: true }))).rejects.toThrow(/mandatory proof/);
    const key = randomUUID();
    const g1 = await grn.createGrn(admin, { ...grnInput(po.id, [{ poLineId: line, receivedQty: "40" }]), clientKey: key });
    expect((await grn.createGrn(admin, { ...grnInput(po.id, [{ poLineId: line, receivedQty: "40" }]), clientKey: key })).duplicate).toBe(true);
    // No photo / no challan → refused.
    await expect(grn.grnAction(admin, g1.id, "submit", { version: 1 })).rejects.toThrow(/Material photos.*Supplier delivery challan/);
    await proof(admin, "grn", g1.id, "MATERIAL_PHOTO");
    await expect(grn.grnAction(admin, g1.id, "submit", { version: 1 })).rejects.toThrow(/Supplier delivery challan/);
    // A PDF does not satisfy the photo slot; an archived challan does not count.
    const ch = await proof(admin, "grn", g1.id, "DELIVERY_CHALLAN", pdfBytes());
    await archiveAttachment(admin, ch.id, "wrong file");
    await expect(grn.grnAction(admin, g1.id, "submit", { version: 1 })).rejects.toThrow(/Supplier delivery challan/);
    // Batch 5: metadata alone is not proof. A challan whose Storage object vanished (or never arrived) is refused.
    const lost = await proof(admin, "grn", g1.id, "DELIVERY_CHALLAN", pdfBytes("lost"));
    const { adminBucket } = await import("@/lib/firebase/admin");
    await adminBucket().file(lost.storagePath).delete();
    await expect(grn.grnAction(admin, g1.id, "submit", { version: 1 })).rejects.toThrow(/could not be verified in storage/);
    await archiveAttachment(admin, lost.id, "file missing in storage");
    await proof(admin, "grn", g1.id, "DELIVERY_CHALLAN", pdfBytes());
    await grn.grnAction(admin, g1.id, "submit", { version: 1 });
    expect((await grn.getGrn(admin, g1.id)).grn.status).toBe("POSTED");
    await expect(grn.grnAction(admin, g1.id, "submit", { version: 1 })).rejects.toThrow(/changed by someone else/);
    expect((await balanceOf(orgId, c.ib.cablePolycab, site)).onHand).toBe("40");
    let poDoc = (await ref(orgId, COL.purchaseOrders, po.id).get()).data()!;
    expect(poDoc.status).toBe("PARTIALLY_RECEIVED");
    expect(poDoc.lines[0].acceptedQty).toBe(40000);

    // Damaged quantity needs a damage photo; accepted excludes damage.
    const g2 = await grn.createGrn(admin, grnInput(po.id, [{ poLineId: line, receivedQty: "30", damagedQty: "5" }]));
    await proof(admin, "grn", g2.id, "MATERIAL_PHOTO");
    await proof(admin, "grn", g2.id, "SUPPLIER_INVOICE", pdfBytes("inv"));
    await expect(grn.grnAction(admin, g2.id, "submit", { version: 1 })).rejects.toThrow(/Damaged/);
    await proof(admin, "grn", g2.id, "DAMAGE_PHOTO");
    await grn.grnAction(admin, g2.id, "submit", { version: 1 });
    expect((await balanceOf(orgId, c.ib.cablePolycab, site)).onHand).toBe("65");

    // Two receipts racing for the remaining 35: only one can be accepted.
    const ga = await grn.createGrn(admin, grnInput(po.id, [{ poLineId: line, receivedQty: "35" }]));
    const gb = await grn.createGrn(admin, grnInput(po.id, [{ poLineId: line, receivedQty: "35" }]));
    for (const g of [ga, gb]) {
      await proof(admin, "grn", g.id, "MATERIAL_PHOTO");
      await proof(admin, "grn", g.id, "DELIVERY_CHALLAN", pdfBytes());
    }
    const race = await Promise.allSettled([grn.grnAction(admin, ga.id, "submit", { version: 1 }), grn.grnAction(admin, gb.id, "submit", { version: 1 })]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(String((race.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/exceed the ordered quantity|no longer open for receipt/);
    expect((await balanceOf(orgId, c.ib.cablePolycab, site)).onHand).toBe("100");
    poDoc = (await ref(orgId, COL.purchaseOrders, po.id).get()).data()!;
    expect(poDoc.status).toBe("FULLY_RECEIVED");
    // Posted proof is locked.
    const files = await adminDb().collection(`orgs/${orgId}/attachments`).where("entityId", "==", g1.id).where("deleted", "==", false).get();
    expect(files.docs.every((f) => f.get("locked") === true)).toBe(true);
    // Delivered quantity reached the Sales Order (direct supplier-to-site).
    const so = (await adminDb().collection(`orgs/${orgId}/salesOrders`).where("projectId", "==", c.projectA.id).get()).docs[0]!;
    expect(so.get("lines")[0].deliveredQty).toBe(100000);
    expect(so.get("status")).toBe("FULFILLED");

    // Reversal: Super Admin only.
    await expect(grn.grnAction(admin, g1.id, "reverse", { version: await version("grns", g1.id), note: "wrong PO" })).rejects.toThrow(/Super Admin/);
    await grn.grnAction(sa, g1.id, "reverse", { version: await version("grns", g1.id), note: "wrong PO" });
    expect((await balanceOf(orgId, c.ib.cablePolycab, site)).onHand).toBe("60");
    poDoc = (await ref(orgId, COL.purchaseOrders, po.id).get()).data()!;
    expect(poDoc.lines[0].acceptedQty).toBe(60000);
    expect((await inventoryIntegrityReport(orgId)).errors).toBe(0);
  });

  it("general / combined PO into the warehouse keeps a project's share reserved for it", async () => {
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    const po = await seedPo({ projectId: null, locationId: sys.WAREHOUSE, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "25", requirementId: projectRequirementId(orgId, c.projectA.id, c.ib.cablePolycab) }] });
    const g = await grn.createGrn(admin, grnInput(po.id, [{ poLineId: po.lines[0]!.id, receivedQty: "25" }]));
    await proof(admin, "grn", g.id, "MATERIAL_PHOTO");
    await proof(admin, "grn", g.id, "DELIVERY_CHALLAN", pdfBytes());
    await grn.grnAction(admin, g.id, "submit", { version: 1 });
    // Capped at what the Sales Order still needs (10 of 25).
    const b = await balanceOf(orgId, c.ib.cablePolycab, sys.WAREHOUSE);
    expect(b).toMatchObject({ onHand: "25", reserved: "10" });
    expect(b.reservedBy[c.projectA.id]).toBe("10");
    // Project B cannot use project A's 10.
    await seedConfirmedSo(sa, { projectId: c.projectB.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "20" }] });
    await expect(siteIssue.issueMaterialToSite(admin, { projectId: c.projectB.id, fromLocationId: sys.WAREHOUSE, clientKey: randomUUID(), issueNow: true, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "16" }] })).rejects.toThrow(/reserved for other projects/);
    expect((await inventoryIntegrityReport(orgId)).errors).toBe(0);
  });

  it("site challan: within the Sales Order, consumes the reservation, site receipt with proof, damage and discrepancy", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "50" });
    await seedStock(sa, { itemBrandId: c.ib.pipeFinolex, quantity: "5" });
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "20" }] });
    await locations.reserveStock(sa, { projectId: c.projectA.id, itemBrandId: c.ib.cablePolycab, locationId: sys.WAREHOUSE, quantity: "12" });
    const issue = (qty: string, ib = c.ib.cablePolycab, key = randomUUID(), issueNow = true) => siteIssue.issueMaterialToSite(admin, { projectId: c.projectA.id, fromLocationId: sys.WAREHOUSE, clientKey: key, issueNow, lines: [{ itemBrandId: ib, quantity: qty }] });

    await expect(issue("1", c.ib.pipeFinolex)).rejects.toThrow(/not on a confirmed Sales Order/);
    await expect(issue("21")).rejects.toThrow(/only 20 is still authorised/);
    const draft = await issue("5", c.ib.cablePolycab, randomUUID(), false);
    expect(draft.status).toBe("DRAFT");
    // The draft counts against the Sales Order.
    await expect(issue("16")).rejects.toThrow(/only 15 is still authorised/);
    const key = randomUUID();
    const sent = await issue("10", c.ib.cablePolycab, key);
    expect((await issue("10", c.ib.cablePolycab, key)).duplicate).toBe(true);
    expect(sent.status).toBe("DISPATCHED");
    // The issue consumed 10 of the 12 reserved; stock now in transit.
    expect(await balanceOf(orgId, c.ib.cablePolycab, sys.WAREHOUSE)).toMatchObject({ onHand: "40", reserved: "2" });
    expect((await balanceOf(orgId, c.ib.cablePolycab, sys.TRANSIT)).onHand).toBe("10");
    const data = await siteIssue.siteIssueData(admin, c.projectA.id);
    expect(data.rows[0]).toMatchObject({ required: "20", issued: "10", inTransit: "10", remaining: "10", reservedForProject: "2" });

    // Site receipt: needs photo + signed challan; damaged → quarantine; shortage stays in transit.
    const cl = (await challan.getChallan(admin, sent.id)).challan.lines[0]!;
    const g = await grn.createGrn(admin, { clientKey: randomUUID(), challanId: sent.id, receiptDate: "2026-12-01", lines: [{ challanLineId: cl.id, receivedQty: "9", damagedQty: "1" }] });
    await proof(admin, "grn", g.id, "MATERIAL_PHOTO");
    await expect(grn.grnAction(admin, g.id, "submit", { version: 1 })).rejects.toThrow(/Signed challan/);
    await proof(admin, "grn", g.id, "SIGNED_CHALLAN", pdfBytes("signed"));
    await expect(grn.grnAction(admin, g.id, "submit", { version: 1 })).rejects.toThrow(/Damaged/);
    await proof(admin, "grn", g.id, "DAMAGE_PHOTO");
    await grn.grnAction(admin, g.id, "submit", { version: 1 });
    const site = await ensureSiteLocationFs(orgId, c.projectA.id);
    expect((await balanceOf(orgId, c.ib.cablePolycab, site)).onHand).toBe("8");
    expect((await balanceOf(orgId, c.ib.cablePolycab, sys.QUARANTINE)).onHand).toBe("1");
    expect((await balanceOf(orgId, c.ib.cablePolycab, sys.TRANSIT)).onHand).toBe("1");
    expect((await challan.getChallan(admin, sent.id)).challan.status).toBe("PARTIALLY_RECEIVED");

    // Discrepancy: write-off is owner-only; return to source works for others.
    const v = await version("challans", sent.id);
    await expect(challan.challanAction(admin, sent.id, "close_discrepancy", { version: v, note: "short", resolution: "WRITE_OFF" })).rejects.toThrow(/Stock adjustments/);
    await challan.challanAction(admin, sent.id, "close_discrepancy", { version: v, note: "1 short, returned", resolution: "RETURN" });
    expect((await balanceOf(orgId, c.ib.cablePolycab, sys.TRANSIT)).onHand).toBe("0");
    expect((await balanceOf(orgId, c.ib.cablePolycab, sys.WAREHOUSE)).onHand).toBe("41");
    expect((await challan.getChallan(admin, sent.id)).challan.status).toBe("CLOSED");

    // Cancelling the draft releases its Sales-Order quantity.
    await challan.challanAction(admin, draft.id, "cancel", { version: 1, note: "not needed" });
    const pm = (await adminDb().doc(`orgs/${orgId}/projectMaterial/${c.projectA.id}__${c.ib.cablePolycab}`).get()).data()!;
    expect(pm.challan).toMatchObject({ draft: 0, sent: 10000, received: 9000, damaged: 1000, writtenOff: 1000 });

    // Consumption at site + views.
    await locations.recordConsumption(admin, { projectId: c.projectA.id, itemBrandId: c.ib.cablePolycab, quantity: "3", txnDate: today(), idempotencyKey: randomUUID() });
    expect((await balanceOf(orgId, c.ib.cablePolycab, site)).onHand).toBe("5");
    const ov = await stockOverview(admin, {});
    expect(ov.rows.find((r) => r.itemBrandId === c.ib.cablePolycab)).toMatchObject({ physical: "41", site: "5", damaged: "1", reserved: "2" });
    // Inventory views are warehouse-only: the site store appears only with a project / location filter.
    expect((await locations.listLocationBalances(admin, {})).rows.some((r) => r.location.id === site)).toBe(false);
    const bal = await locations.listLocationBalances(admin, { projectId: c.projectA.id });
    expect(bal.rows.map((r) => r.onHand)).toEqual(["5"]);
    expect((await inventory.getLedger(admin, { itemId: c.items.cable.id })).total).toBeGreaterThan(5);
    expect((await inventoryIntegrityReport(orgId)).errors).toBe(0);
  });

  it("manual adjustments: owner only with evidence, idempotent, reversal once; reconciliation detects tampering", async () => {
    const input = { itemBrandId: c.ib.cablePolycab, type: "ADJUSTMENT", direction: "IN", quantity: "7", txnDate: today(), reason: "Physical count", idempotencyKey: randomUUID() };
    const evidence = { fileName: "count.png", bytes: pngBytes("count") };
    await expect(inventory.postStockMovement(admin, input, evidence)).rejects.toThrow(/permission/);
    await expect(inventory.postStockMovement(sa, input, null)).rejects.toThrow(/evidence/i);
    const first = await inventory.postStockMovement(sa, input, evidence);
    expect(first.duplicate).toBe(false);
    expect((await inventory.postStockMovement(sa, input, evidence)).duplicate).toBe(true);
    const ev = await adminDb().collection(`orgs/${orgId}/attachments`).where("entityType", "==", "stock_txn").get();
    expect(ev.size).toBe(1);
    expect(ev.docs[0]!.get("locked")).toBe(true);
    await expect(locations.reverseStockEntry(admin, first.txn.id, { reason: "Counted twice" })).rejects.toThrow(/permission/);
    await locations.reverseStockEntry(sa, first.txn.id, { reason: "Counted twice" });
    await expect(locations.reverseStockEntry(sa, first.txn.id, { reason: "Counted twice" })).rejects.toThrow(/already reversed/);
    expect((await balanceOf(orgId, c.ib.cablePolycab, sys.WAREHOUSE)).onHand).toBe("0");
    const ledger = await inventory.getLedger(sa, {});
    expect(ledger.rows.find((r) => r.id === first.txn.id)?.reversedBy).not.toBeNull();

    // Opening stock on a brand link (owner only) goes through the engine.
    const brand = await inventory.createBrand(sa, { name: "Havells" });
    await expect(inventory.linkBrand(admin, { itemId: c.items.cable.id, brandId: brand.id, openingQty: "3" })).rejects.toThrow(/permission/);
    const link = await inventory.linkBrand(sa, { itemId: c.items.cable.id, brandId: brand.id, openingQty: "3" });
    expect((await balanceOf(orgId, link.id, sys.WAREHOUSE)).onHand).toBe("3");
    expect((await inventory.getItem(sa, c.items.cable.id)).positions.find((p) => p.id === link.id)).toMatchObject({ currentQty: "3", closing: "3", transactionCount: 1 });

    expect((await inventoryIntegrityReport(orgId)).errors).toBe(0);
    // Tamper with a balance outside the engine → the report catches it.
    await adminDb().doc(`orgs/${orgId}/stockBalances/${link.id}__${sys.WAREHOUSE}`).update({ onHand: 4000 });
    const report = await inventoryIntegrityReport(orgId);
    expect(report.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["ledger_vs_balance", "balance_vs_total"]));
  });

  it("allowed brands at site: issue any allowed brand against the line, the order counts them together", async () => {
    const sales = await import("@/modules/sales/sales-order");
    const sys = await systemLocationsFs(orgId);
    // 4 Finolex + 5 Polycab in the warehouse; the order allows either for 6 m.
    await seedStock(admin, { itemBrandId: c.ib.cableFinolex, quantity: "4" });
    await seedStock(admin, { itemBrandId: c.ib.cablePolycab, quantity: "5" });
    const so = await sales.createSalesOrder(admin, { projectId: c.projectA.id, partyId: c.client.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cablePolycab, allowedItemBrandIds: [c.ib.cablePolycab, c.ib.cableFinolex], quantity: "6", rate: "100", gstRate: "18" }] });
    await sales.salesOrderAction(admin, so.id, "submit", { version: (await sales.getSalesOrder(admin, so.id)).so.version });

    // The issue screen shows one row per allowed brand, sharing the 6 still to issue.
    const data = await siteIssue.siteIssueData(admin, c.projectA.id, sys.WAREHOUSE);
    expect(data.rows.map((r) => [r.itemBrandId, r.brandCount, r.remaining])).toEqual([[c.ib.cablePolycab, 2, "6"], [c.ib.cableFinolex, 2, "6"]]);
    expect(Number(data.rows[0]!.suggested) + Number(data.rows[1]!.suggested)).toBe(6);

    // Together the brands may not exceed the order; 2 Polycab + 4 Finolex on one challan is fine.
    const issue = (lines: { itemBrandId: string; quantity: string }[]) => siteIssue.issueMaterialToSite(admin, { projectId: c.projectA.id, fromLocationId: sys.WAREHOUSE, clientKey: randomUUID(), issueNow: true, lines });
    await expect(issue([{ itemBrandId: c.ib.cablePolycab, quantity: "3" }, { itemBrandId: c.ib.cableFinolex, quantity: "4" }])).rejects.toThrow(/only 6 is still authorised/);
    await expect(issue([{ itemBrandId: c.ib.pipeFinolex, quantity: "1" }])).rejects.toThrow(/not on a confirmed Sales Order/);
    const ch = await issue([{ itemBrandId: c.ib.cablePolycab, quantity: "2" }, { itemBrandId: c.ib.cableFinolex, quantity: "4" }]);
    const lines = (await challan.getChallan(admin, ch.id)).challan.lines;
    // Both brands were traced to the order's one line.
    const soLineId = (await sales.getSalesOrder(admin, so.id)).so.lines[0]!.id;
    expect(lines.map((l) => l.soLineId)).toEqual([soLineId, soLineId]);

    // The order line counts both brands: 6 of 6 delivered, order fulfilled, nothing more may be sent.
    const after = await sales.getSalesOrder(admin, so.id);
    expect(after.so.lines[0]).toMatchObject({ deliveredQty: "6" });
    expect(after.so.status).toBe("FULFILLED");
    await expect(issue([{ itemBrandId: c.ib.cablePolycab, quantity: "1" }])).rejects.toThrow(/only 0 is still authorised/);
  });
});
