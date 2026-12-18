import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";
import { seedConfirmedSo, seedStock, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 3 — planning + procurement on Firestore (emulator only), through the public services:
 * buy only the actual shortage, incoming POs reduce what is left, no double ordering (also under
 * concurrency), Sales-Order bound project lines, separate warehouse / office POs, optional rate
 * enquiries that move (never add) their allocation, one-step finalize, Super Admin-only amendments.
 */
describe.skipIf(!hasEmulators)("Firestore planning & procurement (emulator)", async () => {
  const { adminDb } = await import("@/lib/firebase/admin");
  const { systemLocationsFs } = await import("@/modules/commercial/core.fs");
  const planning = await import("@/modules/planning/service");
  const ordering = await import("@/modules/planning/ordering");
  const po = await import("@/modules/procurement/po");
  const rfq = await import("@/modules/procurement/rfq");
  const reservations = await import("@/modules/inventory/reservations.fs");
  const { projectItemRequirementId } = await import("@/modules/planning/requirements.fs");
  // Project requirements are per item (all its allowed brands).
  const projectRequirementId = (o: string, projectId: string, ib: string) => projectItemRequirementId(o, projectId, ib === c.ib.pipeFinolex ? c.items.pipe.id : c.items.cable.id);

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

  const line = (itemBrandId: string, quantity: string, extra: Record<string, unknown> = {}) => ({ itemBrandId, quantity, rate: "100", discountPct: "0", gstRate: "18", ...extra });
  const poInput = (projectId: string | null, lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}) => ({ projectId, partyId: c.supplier.id, orderDate: "2026-12-01", lines, ...extra });
  const row = async (projectId: string, itemBrandId: string) => (await planning.getMrp(sa, { projectId, view: "all" })).rows.find((r) => r.itemBrandId === itemBrandId)!;
  const reqDoc = async (projectId: string, ib: string) => (await adminDb().doc(`orgs/${orgId}/requirements/${projectRequirementId(orgId, projectId, ib)}`).get()).data()!;

  it("two projects, partial stock, reservations and incoming POs: only the actual shortage can be bought", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "6" });
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    await seedConfirmedSo(sa, { projectId: c.projectB.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "8" }] });

    // Partial availability: 6 free in the warehouse covers part of each need.
    expect(await row(c.projectA.id, c.ib.cablePolycab)).toMatchObject({ requiredQty: "10", freeStock: "6", toOrder: "4", totalPhysical: "6" });
    expect((await row(c.projectB.id, c.ib.cablePolycab)).toOrder).toBe("2");

    // A reserves the 6 → B sees them as reserved for another project and must buy its full need.
    await reservations.reserveStock(sa, { projectId: c.projectA.id, itemBrandId: c.ib.cablePolycab, locationId: WH, quantity: "6" });
    const a = await row(c.projectA.id, c.ib.cablePolycab);
    expect(a).toMatchObject({ projectReserved: "6", freeStock: "0", toOrder: "4" });
    const b = await row(c.projectB.id, c.ib.cablePolycab);
    expect(b).toMatchObject({ reservedForOthers: "6", freeStock: "0", toOrder: "8", shortage: "8" });

    // Excess purchase rejected; the exact shortage is accepted.
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cablePolycab, "5")]))).rejects.toThrow(/only 4 needs to be bought/);
    const p = await po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cablePolycab, "4")]));
    expect((await row(c.projectA.id, c.ib.cablePolycab)).toOrder).toBe("0");
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cablePolycab, "1")]))).rejects.toThrow(/only 0 needs to be bought/);

    // Finalized → incoming (approved, not yet received) still reduces what is left to buy.
    const v = (await po.getPo(sa, p.id)).po.version;
    await po.poAction(sa, p.id, "finalize", { version: v });
    expect(await row(c.projectA.id, c.ib.cablePolycab)).toMatchObject({ incoming: "4", poPipeline: "0", toOrder: "0" });
    // An edit adds back the document's own earlier quantity only (draft PO of B: 8, then edit to 8 again, never 9).
    const pb = await po.createPo(sa, poInput(c.projectB.id, [line(c.ib.cablePolycab, "8")]));
    const full = await po.getPo(sa, pb.id);
    await po.updatePo(sa, pb.id, full.po.version, poInput(c.projectB.id, [line(c.ib.cablePolycab, "8", { id: full.po.lines[0]!.id })]));
    await expect(po.updatePo(sa, pb.id, full.po.version + 1, poInput(c.projectB.id, [line(c.ib.cablePolycab, "9", { id: full.po.lines[0]!.id })]))).rejects.toThrow(/only 8 needs to be bought/);
    const req = await reqDoc(c.projectB.id, c.ib.cablePolycab);
    expect(Object.values(req.allocations)).toEqual([8000]);
  });

  it("full availability: usable stock covering the need means nothing to buy", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "20" });
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    expect(await row(c.projectA.id, c.ib.cablePolycab)).toMatchObject({ toOrder: "0", status: "AVAILABLE", canReserveNow: "10" });
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cablePolycab, "1")]))).rejects.toThrow(/only 0 needs to be bought/);
  });

  it("concurrent POs for the same shortage: exactly one wins", async () => {
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    const results = await Promise.allSettled([1, 2, 3].map(() => po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cablePolycab, "6")]))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const req = await reqDoc(c.projectA.id, c.ib.cablePolycab);
    expect(Object.values(req.allocations)).toEqual([6000]);
    expect((await row(c.projectA.id, c.ib.cablePolycab)).toOrder).toBe("4");
  });

  it("project POs follow the Sales Order; warehouse and office purchases are separate POs without a project", async () => {
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    await seedConfirmedSo(sa, { projectId: c.projectB.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cableFinolex, quantity: "5" }] });
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.pipeFinolex, "1")]))).rejects.toThrow(/not on a confirmed Sales Order/);
    const bReq = projectRequirementId(orgId, c.projectB.id, c.ib.cableFinolex);
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cableFinolex, "1", { requirementId: bReq })]))).rejects.toThrow(/another project|not on a confirmed/);

    const wh = await po.createPo(sa, poInput(null, [line(c.ib.pipeFinolex, "50")], { purpose: "WAREHOUSE" }));
    const office = await po.createPo(sa, poInput(null, [line(c.ib.pipeFinolex, "2")], { purpose: "OFFICE" }));
    await expect(po.createPo(sa, poInput(null, [line(c.ib.cableFinolex, "1", { requirementId: bReq })], { purpose: "OFFICE" }))).rejects.toThrow(/office purchase cannot carry/);
    const w = (await po.getPo(sa, wh.id)).po;
    expect(w).toMatchObject({ projectId: null, purpose: "WAREHOUSE", deliveryLocationId: WH });
    expect((await po.getPo(sa, office.id)).po).toMatchObject({ projectId: null, purpose: "OFFICE" });
    // A combined order without a project may carry project lines, still capped at their shortage.
    await expect(po.createPo(sa, poInput(null, [line(c.ib.cableFinolex, "6", { requirementId: bReq })]))).rejects.toThrow(/only 5 needs to be bought/);
    const combined = await po.createPo(sa, poInput(null, [line(c.ib.cableFinolex, "5", { requirementId: bReq }), line(c.ib.pipeFinolex, "3")]));
    expect((await po.getPo(sa, combined.id)).po.lines[0]!.requirement?.project?.code).toBe(c.projectB.code);
    // General stock never appears as a project's incoming.
    expect((await row(c.projectB.id, c.ib.cableFinolex)).poPipeline).toBe("5");
    // Lists: filter by purpose-free search.
    expect((await po.listPos(sa, {})).total).toBe(3);
  });

  it("planning orders: combined PO for a project and general stock creates one general requirement, never ordered twice", async () => {
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    await planning.setGeneralPurchaseQty(sa, { itemBrandId: c.ib.pipeFinolex, quantity: "20" });
    const plan = await planning.getMrp(sa, { scope: "all", view: "open" });
    const projRow = plan.rows.find((r) => r.scope === "PROJECT" && r.itemBrandId === c.ib.cablePolycab && r.project?.id === c.projectA.id)!;
    const genRow = plan.rows.find((r) => r.scope === "GENERAL" && r.itemBrandId === c.ib.pipeFinolex)!;
    expect(genRow).toMatchObject({ itemBrandId: c.ib.pipeFinolex, toOrder: "20" });
    const created = await ordering.createPoFromPlanning(sa, { partyId: c.supplier.id, lines: [{ requirementId: projRow.requirementId, itemBrandId: c.ib.cablePolycab, quantity: "10", rate: "90" }, { requirementId: genRow.requirementId, itemBrandId: c.ib.pipeFinolex, quantity: "20", rate: "12" }] });
    const doc = (await po.getPo(sa, created.id)).po;
    expect(doc.projectId).toBeNull();
    expect(doc.deliveryLocationId).toBe(WH);
    const after = await planning.getMrp(sa, { scope: "all", view: "open" });
    expect(after.rows.find((r) => r.scope === "PROJECT" && r.itemBrandId === c.ib.cablePolycab && r.project?.id === c.projectA.id)!.toOrder).toBe("0");
    expect(after.rows.find((r) => r.scope === "GENERAL" && r.itemBrandId === c.ib.pipeFinolex)!.toOrder).toBe("0");
    await expect(ordering.createPoFromPlanning(sa, { partyId: c.supplier.id, lines: [{ requirementId: projRow.requirementId, itemBrandId: c.ib.cablePolycab, quantity: "1", rate: "90" }] })).rejects.toThrow(/Maximum 0|only 0/);
    const ordered = await planning.listPlanningOrders(sa, { scope: "all" });
    expect(ordered.rows).toHaveLength(2);
  });

  it("regression: a planning line must match its requirement — wrong item–brand or a stale / unknown requirement is refused and nothing is ordered", async () => {
    // Was seen on a shared database: picking "the first project row" of the whole plan (another project's requirement)
    // for a line of a different item–brand. The guard is correct and must stay: a PO line can never be allocated to a requirement of another item.
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    await seedConfirmedSo(sa, { projectId: c.projectB.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.pipeFinolex, quantity: "5" }] });
    const plan = await planning.getMrp(sa, { scope: "all", view: "open" });
    const cableA = plan.rows.find((r) => r.scope === "PROJECT" && r.itemBrandId === c.ib.cablePolycab && r.project?.id === c.projectA.id)!;
    const pipeB = plan.rows.find((r) => r.scope === "PROJECT" && r.itemBrandId === c.ib.pipeFinolex && r.project?.id === c.projectB.id)!;
    const order = (lines: { requirementId: string | null; itemBrandId: string }[]) => ordering.createPoFromPlanning(sa, { partyId: c.supplier.id, lines: lines.map((l) => ({ ...l, quantity: "1", rate: "90" })) });
    await expect(order([{ requirementId: cableA.requirementId, itemBrandId: c.ib.pipeFinolex }])).rejects.toThrow(/choose one of the brands allowed for it \(Polycab\)/);
    await expect(order([{ requirementId: pipeB.requirementId, itemBrandId: c.ib.cablePolycab }])).rejects.toThrow(/choose one of the brands allowed for it \(Finolex\)/);
    await expect(order([{ requirementId: cableA.requirementId, itemBrandId: c.ib.cablePolycab }, { requirementId: randomUUID(), itemBrandId: c.ib.pipeFinolex }])).rejects.toThrow(/Line 2 is no longer in material planning/);
    expect((await row(c.projectA.id, c.ib.cablePolycab)).toOrder).toBe("10");
    expect((await row(c.projectB.id, c.ib.pipeFinolex)).toOrder).toBe("5");
    // The correct pairing still works.
    await order([{ requirementId: cableA.requirementId, itemBrandId: c.ib.cablePolycab }, { requirementId: pipeB.requirementId, itemBrandId: c.ib.pipeFinolex }]);
    expect((await row(c.projectA.id, c.ib.cablePolycab)).toOrder).toBe("9");
  });

  it("optional rate enquiry: the PO from a quotation moves the enquiry's allocation, never doubles it", async () => {
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    const r = await rfq.createRfq(sa, { projectId: c.projectA.id, title: "Cable for A", supplierIds: [c.supplier.id, c.supplier2.id], lines: [{ itemId: c.items.cable.id, itemBrandId: c.ib.cablePolycab, quantity: "10" }] });
    expect(await row(c.projectA.id, c.ib.cablePolycab)).toMatchObject({ openRfq: "10", toOrder: "0" });
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cablePolycab, "1")]))).rejects.toThrow(/only 0 needs to be bought/);
    // Enquiry beyond the need is refused too.
    await expect(rfq.createRfq(sa, { projectId: c.projectA.id, title: "Again", supplierIds: [c.supplier.id], lines: [{ itemId: c.items.cable.id, itemBrandId: c.ib.cablePolycab, quantity: "1" }] })).rejects.toThrow(/only 0 needs to be bought/);

    const enquiry = await rfq.getRfq(sa, r.id);
    const rfqLine = enquiry.rfq.lines[0]!;
    await rfq.recordQuotation(sa, { rfqId: r.id, partyId: c.supplier.id, quoteDate: "2026-12-02", lines: [{ rfqLineId: rfqLine.id, itemBrandId: c.ib.cablePolycab, quantity: "10", rate: "95", gstRate: "18" }] });
    const q = (await rfq.getRfq(sa, r.id)).rfq.quotations[0]!;
    expect(q.convertible).toBe(true);
    const created = await rfq.convertQuotationToPo(sa, { quotationId: q.id, lines: [{ quotationLineId: q.lines[0]!.id, quantity: "6" }] });
    let req = await reqDoc(c.projectA.id, c.ib.cablePolycab);
    expect(Object.values(req.allocations as Record<string, number>).sort()).toEqual([4000, 6000]);
    expect(await row(c.projectA.id, c.ib.cablePolycab)).toMatchObject({ openRfq: "4", poPipeline: "6", toOrder: "0" });
    // More than is open on the enquiry is refused.
    await expect(rfq.convertQuotationToPo(sa, { quotationId: q.id, lines: [{ quotationLineId: q.lines[0]!.id, quantity: "5" }] })).rejects.toThrow(/only 4/);
    // Cancelling the PO returns the quantity to the enquiry.
    const v = (await po.getPo(sa, created.id)).po.version;
    await po.poAction(sa, created.id, "cancel", { version: v, note: "Wrong supplier" });
    req = await reqDoc(c.projectA.id, c.ib.cablePolycab);
    expect(Object.values(req.allocations)).toEqual([10000]);
    // Closing the enquiry frees the planning quantity.
    const cur = await rfq.getRfq(sa, r.id);
    await rfq.rfqAction(sa, r.id, "close", { version: cur.rfq.version, note: "Done" });
    expect((await row(c.projectA.id, c.ib.cablePolycab)).toOrder).toBe("10");
  });

  it("finalize is one step for purchase users; amending / cancelling a finalized PO is Super Admin only", async () => {
    const buyer = await memberSession(sa, "PURCHASE");
    const p = await po.createPo(buyer.user, poInput(null, [line(c.ib.pipeFinolex, "10")]));
    await po.poAction(buyer.user, p.id, "finalize", { version: 1 });
    const fin = await po.getPo(buyer.user, p.id);
    expect(fin.po.status).toBe("APPROVED");
    expect(fin.can.amend).toBe(false);
    await expect(po.poAction(buyer.user, p.id, "amend", { version: fin.po.version, note: "Change rate" })).rejects.toThrow(/Only the Super Admin/);
    await expect(po.poAction(buyer.user, p.id, "cancel", { version: fin.po.version, note: "No" })).rejects.toThrow(/Only the Super Admin/);
    await expect(po.poAction(sa, p.id, "finalize", { version: fin.po.version })).rejects.toThrow(/changed by someone else/);
    await po.poAction(sa, p.id, "amend", { version: fin.po.version, note: "Change rate" });
    const am = await po.getPo(sa, p.id);
    expect(am.po).toMatchObject({ status: "DRAFT", revision: 1 });
    expect(am.po.revisions).toHaveLength(1);
  });

  it("allowed brands: one requirement per item, stock of any allowed brand is reserved, the rest can be bought in any allowed brand", async () => {
    const sales = await import("@/modules/sales/sales-order");
    // 4 Finolex in the warehouse; the order allows Polycab or Finolex for 6 m of cable.
    await seedStock(sa, { itemBrandId: c.ib.cableFinolex, quantity: "4" });
    const so = await sales.createSalesOrder(sa, { projectId: c.projectA.id, partyId: c.client.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cablePolycab, allowedItemBrandIds: [c.ib.cablePolycab, c.ib.cableFinolex], quantity: "6", rate: "100", gstRate: "18" }] });
    await sales.salesOrderAction(sa, so.id, "submit", { version: (await sales.getSalesOrder(sa, so.id)).so.version });

    // One requirement for the item, covering both brands.
    const req = await reqDoc(c.projectA.id, c.ib.cablePolycab);
    expect(req).toMatchObject({ perItem: true, itemBrandIds: [c.ib.cablePolycab, c.ib.cableFinolex], requiredQty: 6000, status: "OPEN" });
    const reqs = (await adminDb().collection(`orgs/${orgId}/requirements`).where("projectId", "==", c.projectA.id).get()).docs;
    expect(reqs).toHaveLength(1);

    // The 4 Finolex were reserved automatically; 2 are left to buy.
    const plan = (await planning.getMrp(sa, { projectId: c.projectA.id, view: "all" })).rows;
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ itemBrandIds: [c.ib.cablePolycab, c.ib.cableFinolex], brand: { name: "Polycab / Finolex" }, requiredQty: "6", projectReserved: "4", toOrder: "2" });

    // The rest may be bought in either allowed brand — not in a brand of another item, and never more than needed.
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.pipeFinolex, "1")]))).rejects.toThrow(/not on a confirmed Sales Order/);
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cablePolycab, "3")]))).rejects.toThrow(/only 2 needs to be bought/);
    // From planning: split 1 Polycab + 1 Finolex on one PO, both linked to the item's requirement.
    await expect(ordering.createPoFromPlanning(sa, { partyId: c.supplier.id, lines: [{ requirementId: req.id ?? reqs[0]!.id, itemBrandId: c.ib.cablePolycab, quantity: "2", rate: "90" }, { requirementId: reqs[0]!.id, itemBrandId: c.ib.cableFinolex, quantity: "1", rate: "90" }] })).rejects.toThrow(/only 2 /);
    const made = await ordering.createPoFromPlanning(sa, { partyId: c.supplier.id, lines: [{ requirementId: reqs[0]!.id, itemBrandId: c.ib.cablePolycab, quantity: "1", rate: "90" }, { requirementId: reqs[0]!.id, itemBrandId: c.ib.cableFinolex, quantity: "1", rate: "90" }] });
    const lines = ((await adminDb().doc(`orgs/${orgId}/purchaseOrders/${made.id}`).get()).get("lines") ?? []) as { itemBrandId: string; requirementId: string }[];
    expect(lines.map((l) => [l.itemBrandId, l.requirementId])).toEqual([[c.ib.cablePolycab, reqs[0]!.id], [c.ib.cableFinolex, reqs[0]!.id]]);
    expect((await planning.getMrp(sa, { projectId: c.projectA.id, view: "all" })).rows[0]).toMatchObject({ toOrder: "0" });
    // Nothing left to buy in any brand.
    await expect(po.createPo(sa, poInput(c.projectA.id, [line(c.ib.cableFinolex, "1")]))).rejects.toThrow(/only 0 needs to be bought|only 0 left/);
  });
});
