import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";
import { balanceOf, seedStock, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 3 — sales on Firestore (emulator only), through the public services: quotation → SO,
 * optional client PO ceiling, one-step SO confirmation driving requirements + automatic
 * reservations, Super-Admin-only amendment / close / cancel, concurrency.
 */
describe.skipIf(!hasEmulators)("Firestore sales (emulator)", async () => {
  const quotations = await import("@/modules/sales/quotation");
  const cpos = await import("@/modules/sales/client-po");
  const sales = await import("@/modules/sales/sales-order");
  const billing = await import("@/modules/sales/milestone-billing");
  const projects = await import("@/modules/projects/service");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { systemLocationsFs } = await import("@/modules/commercial/core.fs");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;
  let WH: string;

  const soInput = (projectId: string, lines: { itemBrandId: string; quantity: string; clientPoLineId?: string }[], extra: Record<string, unknown> = {}) => ({ projectId, partyId: c.client.id, orderDate: "2026-12-01", lines: lines.map((l) => ({ ...l, rate: "100", gstRate: "18" })), ...extra });
  const confirm = async (actor: Actor, id: string) => sales.salesOrderAction(actor, id, "submit", { version: (await sales.getSalesOrder(actor, id)).so.version });
  const requirements = async (projectId: string) => (await adminDb().collection(`orgs/${orgId}/requirements`).where("projectId", "==", projectId).get()).docs.map((d) => d.data());
  const reservations = async (projectId: string) => (await adminDb().collection(`orgs/${orgId}/stockReservations`).where("projectId", "==", projectId).where("status", "==", "ACTIVE").get()).docs.map((d) => d.data());

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    WH = (await systemLocationsFs(orgId)).WAREHOUSE;
  });

  it("quotation: create → finalize → accept → convert to a draft SO with its schedule (idempotent)", async () => {
    const q = await quotations.createQuotation(sa, { projectId: c.projectA.id, partyId: c.client.id, quoteDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cablePolycab, description: "Cable", unit: "Mtr", quantity: "10", rate: "100", gstRate: "18" }], milestones: [{ label: "Advance", basis: "PERCENT", value: "50", trigger: "ADVANCE" }, { label: "Delivery", basis: "PERCENT", value: "50", trigger: "ON_DELIVERY" }] });
    expect(q.number).toMatch(/^QT\//);
    let v = (await quotations.getQuotation(sa, q.id)).q.version;
    await quotations.quotationAction(sa, q.id, "submit", { version: v });
    v = (await quotations.getQuotation(sa, q.id)).q.version;
    await quotations.recordAcceptance(sa, q.id, v, { acceptedByName: "Mr Client", note: "Signed copy received" });
    const detail = await quotations.getQuotation(sa, q.id);
    expect(detail.q.status).toBe("ACCEPTED");
    expect(detail.q.total).toBe("1180.00");
    const [a, b] = await Promise.all([quotations.convertToSalesOrder(sa, q.id), quotations.convertToSalesOrder(sa, q.id)]);
    expect(a.soId).toBe(b.soId);
    const so = await sales.getSalesOrder(sa, a.soId);
    expect(so.so.status).toBe("DRAFT");
    expect(so.so.lines[0]).toMatchObject({ quantity: "10", kind: "MATERIAL", itemBrandId: c.ib.cablePolycab });
    const sched = await billing.getSoBilling(sa, a.soId);
    expect(sched.milestones.map((m) => m.amount)).toEqual(["590.00", "590.00"]);
    expect((await quotations.getQuotation(sa, q.id)).q.status).toBe("CONVERTED");
    expect((await sales.sourceQuotationOfSo(sa, a.soId))?.id).toBe(q.id);
  });

  it("parts + order discount + order-level installation: the server recalculates the installation line", async () => {
    const line = (part: string, rate: string, quantity = "1") => ({ kind: "SERVICE", description: `${part} MEP`, unit: "Job", part, quantity, rate, discountPct: "18", gstRate: "18" });
    const so = await sales.createSalesOrder(sa, {
      projectId: c.projectA.id,
      partyId: c.client.id,
      orderDate: "2026-12-07",
      lines: [
        line("Swimming Pool", "8533016"),
        line("SS Bar Stool", "70000", "6"),
        line("Water Body", "2148867"),
        // A wrong rate from the browser is ignored: the server works it out.
        { kind: "INSTALLATION", description: "Drawings, Installation, Testing & Commissioning @12%", unit: "Job", quantity: "5", rate: "1", gstRate: "18", installBasis: "ORDER_PERCENT", installValue: "12", part: "Swimming Pool" },
      ],
    });
    const { so: got } = await sales.getSalesOrder(sa, so.id);
    expect(got.lines.map((l) => l.part)).toEqual(["Swimming Pool", "SS Bar Stool", "Water Body", null]);
    const inst = got.lines[3]!;
    expect([inst.installBasis, inst.quantity, inst.taxable]).toEqual(["ORDER_PERCENT", "1", "1092425.29"]);
    expect(got.taxable).toBe("10195969.35");
  });

  it("bulk item import: creates items and brands, links every brand, and is safe to run twice", async () => {
    const { importItems } = await import("@/modules/inventory/import.fs");
    const rows = [
      { name: "Pump 3 HP 20.75 m3/hr", category: "Pumps", unit: "Nos", description: "3 HP single stage centrifugal pump", brands: ["Pentair", "Wibi"] },
      { name: 'Side Mount Multiport Valve 2"', category: "Filtration", unit: "Nos", brands: ["Pentair", "Wibi"] },
      { name: "Sand Media for Filter", unit: "Kg", brands: ["Local"] },
    ];
    expect(await importItems(sa, rows)).toMatchObject({ itemsCreated: 3, itemsExisting: 0, brandsCreated: 3, linksCreated: 5, errors: [] });
    expect(await importItems(sa, [...rows, { name: "pump 3 hp 20.75 M3/HR", unit: "Nos", brands: ["KSB"] }])).toMatchObject({ itemsCreated: 0, itemsExisting: 4, brandsCreated: 1, linksCreated: 1, errors: [] });
  });

  it("optional client PO: sales orders can never exceed a contract line", async () => {
    const cpo = await cpos.createClientPo(sa, { projectId: c.projectA.id, partyId: c.client.id, clientPoNumber: "ACME/77", poDate: "2026-11-30", lines: [{ description: "Cable supply", unit: "Mtr", quantity: "10", rate: "100", gstRate: "18" }] });
    await expect(cpos.createClientPo(sa, { projectId: c.projectA.id, partyId: c.client.id, clientPoNumber: "acme/77", poDate: "2026-11-30", lines: [{ description: "x", unit: "Nos", quantity: "1", rate: "1", gstRate: "18" }] })).rejects.toThrow(/already recorded/);
    await cpos.clientPoAction(sa, cpo.id, "submit", { version: 1 });
    const detail = await cpos.getClientPo(sa, cpo.id);
    expect(detail.cpo.status).toBe("ACTIVE");
    const lineId = detail.cpo.lines[0]!.id;
    await expect(sales.createSalesOrder(sa, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "11", clientPoLineId: lineId }], { clientPoId: cpo.id }))).rejects.toThrow(/only 10/);
    const so1 = await sales.createSalesOrder(sa, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "6", clientPoLineId: lineId }], { clientPoId: cpo.id }));
    await expect(sales.createSalesOrder(sa, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "5", clientPoLineId: lineId }], { clientPoId: cpo.id }))).rejects.toThrow(/only 4/);
    const prefill = await sales.salesOrderPrefill(sa, { clientPoId: cpo.id });
    expect(prefill.lines[0]!.quantity).toBe("4");
    await confirm(sa, so1.id);
    expect((await cpos.getClientPo(sa, cpo.id)).cpo.lines[0]!.progress.ordered).toBe("6");
  });

  it("confirm in one step: requirements + automatic reservation; two projects share the same stock", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "10" });
    const soA = await sales.createSalesOrder(sa, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "8" }]));
    await sales.updateSalesOrder(sa, soA.id, 1, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "8" }, { itemBrandId: c.ib.pipeFinolex, quantity: "3" }]));
    await confirm(sa, soA.id);
    const a = await sales.getSalesOrder(sa, soA.id);
    expect(a.so.status).toBe("APPROVED");
    expect(a.can.edit).toBe(false);
    await expect(sales.updateSalesOrder(sa, soA.id, a.so.version, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "1" }]))).rejects.toThrow(/locked/);
    const reqA = await requirements(c.projectA.id);
    expect(reqA.map((r) => [r.itemBrandId, r.requiredQty, r.status]).sort()).toEqual([[c.ib.cablePolycab, 8000, "OPEN"], [c.ib.pipeFinolex, 3000, "OPEN"]].sort());
    expect((await reservations(c.projectA.id)).map((r) => [r.itemBrandId, r.quantity, r.soId, r.auto])).toEqual([[c.ib.cablePolycab, 8000, soA.id, true]]);
    // Project status moved PLANNING → ACTIVE.
    expect((await projects.getProject(sa, c.projectA.id)).project.status).toBe("ACTIVE");

    const soB = await sales.createSalesOrder(sa, soInput(c.projectB.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "8" }]));
    await confirm(sa, soB.id);
    expect((await reservations(c.projectB.id)).map((r) => r.quantity)).toEqual([2000]);
    expect(await balanceOf(orgId, c.ib.cablePolycab, WH)).toMatchObject({ onHand: "10", reserved: "10" });
    const list = await sales.listSalesOrders(sa, {});
    expect(list.total).toBe(2);
    expect(list.byStatus.APPROVED?.count).toBe(2);
  });

  it("amendments: requested by an Admin, decided only by the Super Admin; Admin cannot close / cancel", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "20" });
    const admin = await memberSession(sa, "ADMIN");
    await projects.updateProject(sa, c.projectA.id, { name: "Tower A", siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "PLANNING", memberIds: [admin.id] });
    const so = await sales.createSalesOrder(admin.user, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "8" }]));
    await confirm(admin.user, so.id);
    const cur = await sales.getSalesOrder(admin.user, so.id);
    await expect(sales.salesOrderAction(admin.user, so.id, "close", { version: cur.so.version, note: "done" })).rejects.toThrow(/Super Admin/);
    await expect(sales.salesOrderAction(admin.user, so.id, "cancel", { version: cur.so.version, note: "no" })).rejects.toThrow(/Super Admin/);
    const line = cur.so.lines[0]!;
    const amend = { reason: "Client wants more cable", lines: [{ id: line.id, itemBrandId: c.ib.cablePolycab, quantity: "12", rate: "100", gstRate: "18" }] };
    const req = await sales.requestSoAmendment(admin.user, so.id, amend);
    await expect(sales.requestSoAmendment(admin.user, so.id, amend)).rejects.toThrow(/already a pending amendment/);
    await expect(sales.decideSoAmendment(admin.user, req.id, "approve", null)).rejects.toThrow(/Super Admin/);
    expect((await sales.listPendingSoAmendments(sa)).map((r) => r.id)).toEqual([req.id]);
    const res = await sales.decideSoAmendment(sa, req.id, "approve", null);
    expect(res).toEqual({ applied: true, revision: 1 });
    const after = await sales.getSalesOrder(sa, so.id);
    expect(after.so.revision).toBe(1);
    expect(after.so.lines[0]!.quantity).toBe("12");
    expect((await requirements(c.projectA.id))[0]!.requiredQty).toBe(12000);
    // The added need was reserved automatically from free warehouse stock.
    expect((await reservations(c.projectA.id)).reduce((a, r) => a + r.quantity, 0)).toBe(12000);
    expect(after.pendingRequest).toBeNull();
  });

  it("Super Admin cancel releases the order's reservations and cancels its requirements", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "5" });
    const so = await sales.createSalesOrder(sa, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "4" }]));
    await confirm(sa, so.id);
    expect((await balanceOf(orgId, c.ib.cablePolycab, WH)).reserved).toBe("4");
    await sales.salesOrderAction(sa, so.id, "cancel", { version: (await sales.getSalesOrder(sa, so.id)).so.version, note: "Client withdrew" });
    expect((await balanceOf(orgId, c.ib.cablePolycab, WH)).reserved).toBe("0");
    expect((await requirements(c.projectA.id))[0]!.status).toBe("CANCELLED");
    expect((await sales.getSalesOrder(sa, so.id)).so.status).toBe("CANCELLED");
  });

  it("concurrent double confirmation: exactly one succeeds, one reservation set", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "10" });
    const so = await sales.createSalesOrder(sa, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "6" }]));
    const r = await Promise.allSettled([sales.salesOrderAction(sa, so.id, "submit", { version: 1 }), sales.salesOrderAction(sa, so.id, "submit", { version: 1 })]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await reservations(c.projectA.id)).map((x) => x.quantity)).toEqual([6000]);
    expect(await balanceOf(orgId, c.ib.cablePolycab, WH)).toMatchObject({ reserved: "6" });
  });

  it("several allowed brands on one line + extra discount on the total: saved, reloaded, and checked by the server", async () => {
    const so = await sales.createSalesOrder(sa, {
      projectId: c.projectA.id,
      partyId: c.client.id,
      orderDate: "2026-12-01",
      extraDiscount: { mode: "AMOUNT", value: "100" },
      lines: [
        { itemBrandId: c.ib.cablePolycab, allowedItemBrandIds: [c.ib.cablePolycab, c.ib.cableFinolex], quantity: "10", rate: "100", discountPct: "10", itemDiscountPct: "10", gstRate: "18" },
        { itemBrandId: c.ib.pipeFinolex, quantity: "5", rate: "200", discountPct: "0", itemDiscountPct: "0", gstRate: "18" },
      ],
    });
    const { so: got } = await sales.getSalesOrder(sa, so.id);
    expect(got.lines[0]).toMatchObject({ itemBrandId: c.ib.cablePolycab, allowedItemBrandIds: [c.ib.cablePolycab, c.ib.cableFinolex], allowedBrands: ["Polycab", "Finolex"], description: "Copper cable 2.5mm", itemDiscountPct: "10.00" });
    expect(got.lines[1]).toMatchObject({ allowedItemBrandIds: [c.ib.pipeFinolex], allowedBrands: ["Finolex"] });
    expect(got.extraDiscount).toEqual({ mode: "AMOUNT", value: "100" });
    // 900 + 1000 after line discounts = 1900; ₹100 extra off → 1800 taxable.
    expect(got.taxable).toBe("1800.00");

    // Brands of two different items on one line are refused.
    await expect(sales.createSalesOrder(sa, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "1" }].map((l) => ({ ...l, allowedItemBrandIds: [c.ib.cablePolycab, c.ib.pipeFinolex] }))))).rejects.toThrow(/same item/);
    // An extra discount above the order value is refused.
    await expect(sales.createSalesOrder(sa, soInput(c.projectA.id, [{ itemBrandId: c.ib.cablePolycab, quantity: "1" }], { extraDiscount: { mode: "AMOUNT", value: "5000" } }))).rejects.toThrow(/more than the order value/);
  });

  it("allowed brands travel: quotation → sales order, and client PO → new sales order", async () => {
    const both = [c.ib.cablePolycab, c.ib.cableFinolex];
    const q = await quotations.createQuotation(sa, { projectId: c.projectA.id, partyId: c.client.id, quoteDate: "2026-12-01", lines: [{ allowedItemBrandIds: both, description: "Copper cable 2.5mm\nFRLS, 1100 V", unit: "Mtr", quantity: "10", rate: "100", gstRate: "18" }], milestones: [{ label: "Advance", basis: "PERCENT", value: "100", trigger: "ADVANCE" }] });
    const ql = (await quotations.getQuotation(sa, q.id)).q.lines[0]!;
    expect(ql).toMatchObject({ itemBrandId: c.ib.cablePolycab, allowedItemBrandIds: both, brand: "Polycab / Finolex" });
    let v = (await quotations.getQuotation(sa, q.id)).q.version;
    await quotations.quotationAction(sa, q.id, "submit", { version: v });
    v = (await quotations.getQuotation(sa, q.id)).q.version;
    await quotations.recordAcceptance(sa, q.id, v, { acceptedByName: "Mr Client", note: "Signed copy received" });
    const { soId } = await quotations.convertToSalesOrder(sa, q.id);
    expect((await sales.getSalesOrder(sa, soId)).so.lines[0]).toMatchObject({ allowedItemBrandIds: both, allowedBrands: ["Polycab", "Finolex"], description: "Copper cable 2.5mm\nFRLS, 1100 V" });
    // Brands of two items on one quotation line are refused.
    await expect(quotations.createQuotation(sa, { projectId: c.projectA.id, partyId: c.client.id, quoteDate: "2026-12-01", lines: [{ allowedItemBrandIds: [c.ib.cablePolycab, c.ib.pipeFinolex], description: "x", unit: "Nos", quantity: "1", rate: "1", gstRate: "18" }], milestones: [{ label: "Advance", basis: "PERCENT", value: "100", trigger: "ADVANCE" }] })).rejects.toThrow(/same item/);

    const cpo = await cpos.createClientPo(sa, { projectId: c.projectA.id, partyId: c.client.id, clientPoNumber: "ACME/BR", poDate: "2026-11-30", lines: [{ allowedItemBrandIds: [c.ib.cableFinolex], description: "Copper cable 2.5mm", unit: "Mtr", quantity: "10", rate: "100", gstRate: "18" }, { description: "Laying charges", unit: "Job", quantity: "1", rate: "500", gstRate: "18" }] });
    await cpos.clientPoAction(sa, cpo.id, "submit", { version: 1 });
    const cl = (await cpos.getClientPo(sa, cpo.id)).cpo.lines;
    expect(cl[0]).toMatchObject({ itemId: c.items.cable.id, allowedItemBrandIds: [c.ib.cableFinolex], allowedBrands: ["Finolex"] });
    expect(cl[1]).toMatchObject({ itemId: null, allowedItemBrandIds: [] });
    const pre = await sales.salesOrderPrefill(sa, { clientPoId: cpo.id });
    expect(pre.lines.map((l) => l.allowedItemBrandIds)).toEqual([[c.ib.cableFinolex], []]);
  });
});
