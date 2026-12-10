import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";
import { seedConfirmedSo, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Company accounts overview + material-planning "Rates & orders" (emulator):
 *  - the overview equals the sum of the per-project Accounts figures; warehouse / office purchases stay apart;
 *  - narrowing by project / client;
 *  - item insight: lowest valid supplier rate, open POs (not of projects the user may not see).
 */
describe.skipIf(!hasEmulators)("Accounts overview & item purchase insight (emulator)", async () => {
  const acc = await import("@/modules/insights/project-accounts");
  const { itemPurchaseInsightFs } = await import("@/modules/planning/item-insight.fs");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { enc } = await import("@/lib/firebase/numbers");
  const { nowTs } = await import("@/lib/firebase/store");
  const { addMoney } = await import("@/lib/money");
  const { can } = await import("@/lib/permissions/definitions");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;

  async function seedPo(o: { projectId: string | null; purpose: string; partyId: string; rate: string; status?: string; orderDate?: string; requirementId?: string | null }) {
    const id = randomUUID();
    const taxable = String(100 * Number(o.rate));
    const total = (Number(taxable) * 1.18).toFixed(2);
    await adminDb().doc(`orgs/${orgId}/purchaseOrders/${id}`).set({
      organizationId: orgId, number: `PO/TEST/${id.slice(0, 4)}`, revision: 0, status: o.status ?? "APPROVED", projectId: o.projectId, partyId: o.partyId, purpose: o.purpose, orderDate: o.orderDate ?? "2026-12-01", expectedDate: null, taxMode: "INTRA",
      taxable: enc.money(taxable), total: enc.money(total), charges: 0, chargesGstRate: 0, version: 1, createdById: sa.id, createdAt: nowTs(), updatedAt: nowTs(),
      itemBrandIds: [c.ib.cablePolycab], requirementIds: o.requirementId ? [o.requirementId] : [],
      lines: [{ id: randomUUID(), lineNo: 1, itemBrandId: c.ib.cablePolycab, itemId: c.items.cable.id, requirementId: o.requirementId ?? null, unit: "Mtr", quantity: enc.qty("100"), rate: enc.rate(o.rate), discountPct: 0, gstRate: enc.pct("18"), taxable: enc.money(taxable), taxAmount: enc.money((Number(total) - Number(taxable)).toFixed(2)), total: enc.money(total), receivedQty: 0, acceptedQty: 0, rejectedQty: 0, returnedQty: 0, billedQty: 0 }],
    });
    return id;
  }

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    const so = await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, number: "SO/TEST/0001", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "100", rate: "150" }] });
    await adminDb().doc(`orgs/${orgId}/salesOrders/${so.id}`).update({ taxable: enc.money("15000"), taxAmount: enc.money("2700"), total: enc.money("17700") });
  });

  it("overview = sum of the project Accounts figures; warehouse purchases are kept apart", async () => {
    await seedPo({ projectId: c.projectA.id, purpose: "PROJECT", partyId: c.supplier.id, rate: "100" });
    await seedPo({ projectId: null, purpose: "WAREHOUSE", partyId: c.supplier.id, rate: "50" });
    const o = await acc.accountsOverview(sa);
    const perProject = await Promise.all([c.projectA.id, c.projectB.id].map((id) => acc.projectAccountsDashboard(sa, id, { estimate: false })));
    expect(o.totals.salesOrderValue).toBe(addMoney("0", ...perProject.map((d) => d.figures.salesOrderValue)));
    expect(o.totals.salesOrderValue).toBe("17700.00");
    expect(o.totals.poValue).toBe(addMoney("0", ...perProject.map((d) => d.supplier.poValue)));
    expect(o.totals.poValue).toBe("11800.00"); // the warehouse PO never reaches project figures
    expect(o.general.poValue).toBe("5900.00");
  });

  it("narrows to one project or one client", async () => {
    const onlyA = await acc.accountsOverview(sa, { projectId: c.projectA.id });
    expect(onlyA.rows.map((r) => r.project.id)).toEqual([c.projectA.id]);
    expect(onlyA.general.poValue).toBe("0.00"); // warehouse block only on the company-wide view
    const byClient = await acc.accountsOverview(sa, { clientId: c.client.id });
    expect(byClient.rows.map((r) => r.project.id)).toEqual([c.projectA.id]);
    const otherClient = await acc.accountsOverview(sa, { clientId: c.supplier.id });
    expect(otherClient.rows).toEqual([]);
  });

  it("item insight: latest rate per supplier, lowest first, and the open purchase orders", async () => {
    await seedPo({ projectId: c.projectA.id, purpose: "PROJECT", partyId: c.supplier.id, rate: "100", orderDate: "2026-11-01" });
    await seedPo({ projectId: c.projectA.id, purpose: "PROJECT", partyId: c.supplier.id, rate: "95", orderDate: "2026-12-01" });
    const openB = await seedPo({ projectId: c.projectB.id, purpose: "PROJECT", partyId: c.supplier2.id, rate: "90" });
    const i = await itemPurchaseInsightFs(sa, c.ib.cablePolycab);
    expect(i.rates.map((r) => [r.partyName, r.netRate])).toEqual([["Cable House", "90.00"], ["Steel Supply", "95.00"]]);
    expect(i.rates.filter((r) => r.lowest).map((r) => r.partyName)).toEqual(["Cable House"]);
    expect(i.rates.find((r) => r.partyName === "Steel Supply")?.number).toMatch(/^PO\/TEST\//); // the latest order (95), not the older one (100)
    expect(i.openPos.map((p) => p.id)).toContain(openB);
    expect(i.openPos.every((p) => p.receiptHref?.startsWith("/site-receipts/new?poId="))).toBe(true);

    // A user who cannot see project B does not get its purchase order listed.
    const emp = await memberSession(sa, "SITE_ENGINEER");
    if (can(emp.user, "po.view") && !can(emp.user, "projects.view_all")) {
      const j = await itemPurchaseInsightFs(emp.user, c.ib.cablePolycab);
      expect(j.openPos.some((p) => p.id === openB)).toBe(false);
    }
  });
});
