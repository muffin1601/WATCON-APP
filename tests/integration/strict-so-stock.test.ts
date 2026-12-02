import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { ensureSiteLocation } from "@/modules/inventory/engine";
import { projectAccountsDashboard } from "@/modules/insights/project-accounts";
import { reserveStock } from "@/modules/inventory/locations";
import { getMrp } from "@/modules/planning/service";
import { createPo, poAction } from "@/modules/procurement/po";
import { createSalesOrder, salesOrderAction } from "@/modules/sales/sales-order";
import { generateSoRunningBill } from "@/modules/sales/so-running-bill";
import { createChallan } from "@/modules/stores/challan";
import { issueMaterialToSite } from "@/modules/stores/site-issue";
import { commercialFixture, day, errorOf, key, receiveWithProof, type CFx } from "./commercial-helpers";

/**
 * Strict Sales Order driven procurement and stock (Batch 5 · verification).
 * The confirmed Sales Order decides which items / brands / quantities a project may buy, reserve and issue.
 */

let fx: CFx;
beforeEach(async () => {
  fx = await commercialFixture();
});

const ver = async (id: string) => (await db.salesOrder.findUniqueOrThrow({ where: { id } })).version;
async function confirmedSo(qty: string, projectId = fx.p1.id, itemBrandId = fx.ibUltra.id) {
  const so = await createSalesOrder(fx.roles.pm.actor, { projectId, partyId: fx.client.id, orderDate: day(), lines: [{ kind: "MATERIAL", itemBrandId, quantity: qty, rate: "500", gstRate: "18" }] });
  await salesOrderAction(fx.roles.pm.actor, so.id, "submit", { version: await ver(so.id) });
  return db.salesOrder.findUniqueOrThrow({ where: { id: so.id }, include: { lines: true } });
}
const rowOf = async (projectId: string, ib: string) => (await getMrp(fx.roles.pu.actor, { scope: "all" })).rows.find((r) => r.scope === "PROJECT" && r.itemBrandId === ib && r.project?.id === projectId)!;
const projectPo = (projectId: string, ib: string, qty: string, requirementId?: string) =>
  createPo(fx.roles.pu.actor, { projectId, partyId: fx.supplier.id, orderDate: day(), lines: [{ itemBrandId: ib, quantity: qty, rate: "400", gstRate: "18", ...(requirementId ? { requirementId } : {}) }] });

describe("project purchasing follows the confirmed Sales Order", () => {
  it("usable stock covers the requirement → nothing to purchase; a shortage → only the shortage", async () => {
    await confirmedSo("60"); // warehouse holds 100 of this item–brand
    expect((await rowOf(fx.p1.id, fx.ibUltra.id)).toOrder).toBe("0");
    await confirmedSo("150", fx.p2.id); // second project: 150 needed, 100 in the warehouse
    const r = await rowOf(fx.p2.id, fx.ibUltra.id);
    expect(Number(r.toOrder)).toBeGreaterThan(0);
    expect(Number(r.toOrder)).toBeLessThanOrEqual(150);
  });

  it("two projects needing the same item share the stock: the first reservation protects it from the second", async () => {
    await confirmedSo("80");
    await confirmedSo("80", fx.p2.id);
    await reserveStock(fx.roles.sk.actor, { projectId: fx.p1.id, itemBrandId: fx.ibUltra.id, locationId: fx.warehouse.id, quantity: "80" });
    const second = await rowOf(fx.p2.id, fx.ibUltra.id);
    expect(second.availableStock).toBe("20"); // 100 − 80 reserved for the other project
    expect(second.reservedForOthers).toBe("80");
    expect(Number(second.toOrder)).toBe(60);
    // The second project cannot take the other project's reserved stock.
    expect((await errorOf(reserveStock(fx.actors.admin, { projectId: fx.p2.id, itemBrandId: fx.ibUltra.id, locationId: fx.warehouse.id, quantity: "30" }))).message).toMatch(/Only 20/);
    expect((await errorOf(issueMaterialToSite(fx.actors.admin, { projectId: fx.p2.id, fromLocationId: fx.warehouse.id, clientKey: key(), lines: [{ itemBrandId: fx.ibUltra.id, quantity: "30" }] }))).message).toMatch(/reserved|available|Insufficient/i);
  });

  it("concurrent reservations of the same stock cannot both succeed", async () => {
    await confirmedSo("100");
    await confirmedSo("100", fx.p2.id);
    const results = await Promise.allSettled([
      reserveStock(fx.roles.sk.actor, { projectId: fx.p1.id, itemBrandId: fx.ibUltra.id, locationId: fx.warehouse.id, quantity: "70" }),
      reserveStock(fx.actors.admin, { projectId: fx.p2.id, itemBrandId: fx.ibUltra.id, locationId: fx.warehouse.id, quantity: "70" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("a project cannot reserve or buy an item that is not on its Sales Order", async () => {
    await confirmedSo("50"); // only ibUltra
    expect((await errorOf(reserveStock(fx.roles.sk.actor, { projectId: fx.p1.id, itemBrandId: fx.ibAcc.id, locationId: fx.warehouse.id, quantity: "5" }))).message).toMatch(/Sales Order/);
    expect((await errorOf(projectPo(fx.p1.id, fx.ibAcc.id, "5"))).message).toMatch(/Sales Order/);
    // Reserving more than the order still needs is refused too.
    expect((await errorOf(reserveStock(fx.roles.sk.actor, { projectId: fx.p1.id, itemBrandId: fx.ibUltra.id, locationId: fx.warehouse.id, quantity: "60" }))).message).toMatch(/Sales Order|more than/i);
  });

  it("procurement above the shortage is rejected; incoming project POs reduce what is left to buy", async () => {
    await confirmedSo("300"); // 100 in stock → shortage 200
    const req = await db.materialRequirement.findFirstOrThrow({ where: { projectId: fx.p1.id, itemBrandId: fx.ibUltra.id } });
    const need = Number((await rowOf(fx.p1.id, fx.ibUltra.id)).toOrder);
    expect(need).toBe(200);
    expect((await errorOf(projectPo(fx.p1.id, fx.ibUltra.id, "301", req.id))).message).toMatch(/needs to be bought|left to order/i);
    const po = await projectPo(fx.p1.id, fx.ibUltra.id, "120", req.id);
    await poAction(fx.actors.admin, po.id, "finalize", { version: (await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).version });
    const after = await rowOf(fx.p1.id, fx.ibUltra.id);
    expect(Number(after.toOrder)).toBe(80); // 200 shortage − 120 on order
    // A second PO beyond the remaining 80 is refused; exactly 80 is fine.
    expect((await errorOf(projectPo(fx.p1.id, fx.ibUltra.id, "81", req.id))).message).toMatch(/only 80 needs to be bought/);
    await projectPo(fx.p1.id, fx.ibUltra.id, "80", req.id);
  });

  it("a project PO line is always tied to the Sales Order requirement (linked automatically, never free-form)", async () => {
    await confirmedSo("300");
    const po = await projectPo(fx.p1.id, fx.ibUltra.id, "50"); // no explicit link
    const line = await db.poLine.findFirstOrThrow({ where: { poId: po.id } });
    expect(line.requirementId).not.toBeNull();
  });

  it("warehouse and office purchases are separate POs without a project", async () => {
    await confirmedSo("10");
    const wh = await createPo(fx.roles.pu.actor, { projectId: null, partyId: fx.supplier.id, orderDate: day(), lines: [{ itemBrandId: fx.ibAcc.id, quantity: "500", rate: "100", gstRate: "0" }] });
    const off = await createPo(fx.roles.pu.actor, { projectId: null, purpose: "OFFICE", partyId: fx.supplier.id, orderDate: day(), lines: [{ itemBrandId: fx.ibAcc.id, quantity: "3", rate: "100", gstRate: "0" }] });
    expect(await db.purchaseOrder.findMany({ where: { id: { in: [wh.id, off.id] } }, select: { projectId: true, purpose: true } })).toEqual(expect.arrayContaining([{ projectId: null, purpose: "WAREHOUSE" }, { projectId: null, purpose: "OFFICE" }]));
    expect((await projectAccountsDashboard(fx.roles.ac.actor, fx.p1.id)).supplier.poValue).toBe("0.00");
  });
});

describe("site challans and running bills stay inside the Sales Order", () => {
  it("a site challan cannot carry an item that is not on the order, or more than the order still allows", async () => {
    await confirmedSo("40");
    const issue = (ib: string, qty: string) => issueMaterialToSite(fx.roles.sk.actor, { projectId: fx.p1.id, fromLocationId: fx.warehouse.id, clientKey: key(), lines: [{ itemBrandId: ib, quantity: qty }] });
    expect((await errorOf(issue(fx.ibAcc.id, "5"))).message).toMatch(/Sales Order/);
    expect((await errorOf(issue(fx.ibUltra.id, "41"))).message).toMatch(/Sales Order|exceed|only/i);
    await issue(fx.ibUltra.id, "25");
    expect((await errorOf(issue(fx.ibUltra.id, "16"))).message).toMatch(/only 15|Sales Order|exceed/i); // 40 − 25 already sent
    await issue(fx.ibUltra.id, "15");
  });

  it("the manual challan form follows the same limits", async () => {
    await confirmedSo("10");
    const site = await db.stockLocation.findFirst({ where: { organizationId: fx.org.id, projectId: fx.p1.id, type: "SITE" } });
    const toLocationId = site?.id ?? (await ensureSiteLocation(db, fx.org.id, fx.p1.id));
    const err = await errorOf(createChallan(fx.roles.sk.actor, { type: "ISSUE_TO_SITE", projectId: fx.p1.id, fromLocationId: fx.warehouse.id, toLocationId, dispatchDate: day(), lines: [{ itemBrandId: fx.ibUltra.id, quantity: "11" }] }));
    expect(err.message).toMatch(/Sales Order|exceed|only/i);
  });

  it("a running bill never exceeds what was dispatched", async () => {
    const so = await confirmedSo("40");
    await issueMaterialToSite(fx.roles.sk.actor, { projectId: fx.p1.id, fromLocationId: fx.warehouse.id, clientKey: key(), lines: [{ itemBrandId: fx.ibUltra.id, quantity: "12" }] });
    const bill = await generateSoRunningBill(fx.roles.pm.actor, { soId: so.id });
    expect((await db.raBillLine.findFirstOrThrow({ where: { raBillId: bill.id } })).claimedQty.toString()).toBe("12");
    expect((await errorOf(generateSoRunningBill(fx.roles.pm.actor, { soId: so.id, lines: [{ soLineId: so.lines[0]!.id, claimedQty: "13" }] }))).message).toMatch(/only 12/);
  });

  it("a partial receipt posts only the received quantity and the bill follows dispatch, not purchase", async () => {
    const so = await confirmedSo("300");
    const req = await db.materialRequirement.findFirstOrThrow({ where: { projectId: fx.p1.id, itemBrandId: fx.ibUltra.id } });
    const po = await projectPo(fx.p1.id, fx.ibUltra.id, "200", req.id);
    await poAction(fx.actors.admin, po.id, "finalize", { version: (await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).version });
    const pl = await db.poLine.findFirstOrThrow({ where: { poId: po.id } });
    await receiveWithProof(fx.roles.se.actor, { clientKey: key(), poId: po.id, receiptDate: day(), lines: [{ poLineId: pl.id, receivedQty: "50" }] });
    expect((await db.poLine.findUniqueOrThrow({ where: { id: pl.id } })).acceptedQty.toString()).toBe("50");
    // Direct supplier-to-site delivery of 50 is billable; nothing more.
    const bill = await generateSoRunningBill(fx.roles.pm.actor, { soId: so.id });
    expect((await db.raBillLine.findFirstOrThrow({ where: { raBillId: bill.id } })).claimedQty.toString()).toBe("50");
  });
});
