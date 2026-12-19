import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Running bills by billing method (emulator):
 *  - DELIVERY: the first bill claims the advance (GST charged); later bills claim delivered value and recover the
 *    advance, taking its GST off so it is not charged twice; unpaid earlier bills are carried as outstanding.
 *  - TERMS: each bill claims the payment-term instalments due (advance on total, delivery per item, installation
 *    when reached); a final bill claims what is left, so the bills add up to the order value.
 */
describe.skipIf(!hasEmulators)("Running bills by payment terms (emulator)", async () => {
  const sales = await import("@/modules/sales/sales-order");
  const runningBills = await import("@/modules/sales/so-running-bill");
  const raBills = await import("@/modules/sales/ra-bill");
  const quick = await import("@/modules/sales/quick-bill");
  const billing = await import("@/modules/sales/milestone-billing");
  const cpos = await import("@/modules/sales/client-po");
  const { adminDb } = await import("@/lib/firebase/admin");
  const { enc } = await import("@/lib/firebase/numbers");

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

  /** Cable 10 m @ ₹100 + Pipe 5 @ ₹200 = ₹2,000 + 18% GST. */
  async function confirmedSo(method: "DELIVERY" | "TERMS", milestones: Record<string, unknown>[]) {
    const so = await sales.createSalesOrder(sa, { projectId: c.projectA.id, partyId: c.client.id, orderDate: "2026-12-01", billingMethod: method, milestones, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10", rate: "100", gstRate: "18" }, { itemBrandId: c.ib.pipeFinolex, quantity: "5", rate: "200", gstRate: "18" }] });
    await sales.salesOrderAction(sa, so.id, "submit", { version: (await sales.getSalesOrder(sa, so.id)).so.version });
    return so.id;
  }
  const deliver = async (soId: string, qty: Record<number, string>) => {
    const ref = adminDb().doc(`orgs/${orgId}/salesOrders/${soId}`);
    const lines = ((await ref.get()).get("lines") as Record<string, unknown>[]).map((l, i) => (qty[i] !== undefined ? { ...l, deliveredQty: enc.qty(qty[i]) } : l));
    await ref.update({ lines });
  };
  const bill = async (id: string) => (await raBills.getRaBill(sa, id)).bill;
  const issue = async (id: string) => {
    await raBills.raBillAction(sa, id, "submit_review", { version: (await bill(id)).version });
    await quick.acceptRaBill(sa, id, {});
  };

  it("delivery billing: advance bill with GST, then delivered value with the advance (and its GST) recovered", async () => {
    const soId = await confirmedSo("DELIVERY", [{ label: "Advance", basis: "PERCENT", value: "30", trigger: "ADVANCE", scope: "PER_ITEM" }, { label: "On delivery", basis: "PERCENT", value: "70", trigger: "ON_DELIVERY" }]);
    expect((await sales.getSalesOrder(sa, soId)).so.billingMethod).toBe("DELIVERY");

    // RA-1: nothing delivered yet — the advance, per item, with GST.
    const pre = await runningBills.soRunningBillPreview(sa, soId);
    expect(pre.terms.map((t) => [t.label, t.claimable])).toEqual([["Advance", "300.00"], ["Advance", "300.00"]]);
    const ra1 = await runningBills.generateSoRunningBill(sa, { soId });
    let b1 = await bill(ra1.id);
    expect([b1.gross, b1.gstAmount, b1.netPayable, b1.advanceRecovery]).toEqual(["600.00", "108.00", "708.00", "0.00"]);
    expect(b1.lines.every((l) => l.ref.kind === "TERM" && l.ref.description.startsWith("Advance 30% — "))).toBe(true);
    await issue(ra1.id);
    b1 = await bill(ra1.id);
    expect(b1.status).toBe("CLIENT_CERTIFIED");

    // The schedule is fixed once a term is claimed.
    await expect(billing.setSoMilestones(sa, soId, { milestones: [{ label: "All on delivery", basis: "PERCENT", value: "100", trigger: "ON_DELIVERY" }] })).rejects.toThrow(/already claimed/);

    // RA-2: all cable delivered (₹1,000). 30% advance recovered with its GST; RA-1 (unpaid) carried as outstanding.
    await deliver(soId, { 0: "10" });
    expect((await runningBills.soRunningBillPreview(sa, soId)).terms.filter((t) => Number(t.claimable) > 0)).toEqual([]);
    const ra2 = await runningBills.generateSoRunningBill(sa, { soId, advanceRecoveryPct: "30" });
    const b2 = await bill(ra2.id);
    // GST only on the value not taxed on the advance bill: 18% × (1,000 − 300) = 126.
    expect([b2.gross, b2.advanceRecovery, b2.advanceRecoveryGst, b2.gstAmount, b2.netPayable]).toEqual(["1000.00", "300.00", "54.00", "126.00", "826.00"]);
    expect(b2.statement.previousOutstanding).toBe("708.00");
    expect(b2.statement.totalPayable).toBe("1534.00");
    // Certification keeps the same rule.
    await issue(ra2.id);
    expect([(await bill(ra2.id)).gstAmount, (await bill(ra2.id)).netPayable]).toEqual(["126.00", "826.00"]);
  });

  it("payment-terms billing: advance on total, delivery per item, installation when reached, final makes 100%", async () => {
    const soId = await confirmedSo("TERMS", [
      { label: "Advance", basis: "PERCENT", value: "30", trigger: "ADVANCE", scope: "TOTAL" },
      { label: "On delivery", basis: "PERCENT", value: "60", trigger: "ON_DELIVERY", scope: "PER_ITEM" },
      { label: "On installation", basis: "PERCENT", value: "10", trigger: "ON_INSTALLATION", scope: "TOTAL" },
    ]);
    const ra1 = await runningBills.generateSoRunningBill(sa, { soId });
    const b1 = await bill(ra1.id);
    expect(b1.lines.map((l) => [l.ref.description, l.claimedAmount])).toEqual([["Advance 30% of order value", "600.00"]]);
    expect([b1.gross, b1.gstAmount, b1.netPayable]).toEqual(["600.00", "108.00", "708.00"]);
    await issue(ra1.id);

    // Half the cable delivered: 60% × ₹500. Installation not reached; nothing is recovered.
    await deliver(soId, { 0: "5" });
    const ra2 = await runningBills.generateSoRunningBill(sa, { soId, advanceRecoveryPct: "50" });
    const b2 = await bill(ra2.id);
    expect(b2.lines.map((l) => [l.ref.description, l.claimedAmount])).toEqual([["On delivery 60% — Copper cable 2.5mm – Polycab", "300.00"]]);
    expect([b2.gross, b2.advanceRecovery, b2.netPayable]).toEqual(["300.00", "0.00", "354.00"]);
    expect(b2.statement.previousOutstanding).toBe("708.00");
    await issue(ra2.id);

    // Installation marked reached: 10% of the order value.
    const ms = (await billing.getSoBilling(sa, soId)).milestones;
    await billing.markMilestoneAchieved(sa, ms.find((m) => m.trigger === "ON_INSTALLATION")!.id, null);
    const ra3 = await runningBills.generateSoRunningBill(sa, { soId });
    expect((await bill(ra3.id)).lines.map((l) => [l.ref.description, l.claimedAmount])).toEqual([["On installation 10% of order value", "200.00"]]);
    await issue(ra3.id);

    // Final bill: the rest of every term (cable 300 + pipe 600 on delivery) — all bills = the order value.
    const ra4 = await runningBills.generateSoRunningBill(sa, { soId, isFinal: true });
    const b4 = await bill(ra4.id);
    expect(b4.gross).toBe("900.00");
    expect(Number(b4.statement.cumulativeValue)).toBe(2000);
  });

  it("contract (client-PO) bills also carry unpaid earlier bills into the next bill's total payable", async () => {
    const cpo = await cpos.createClientPo(sa, { projectId: c.projectA.id, partyId: c.client.id, clientPoNumber: "ACME/99", poDate: "2026-11-30", lines: [{ description: "Civil work", unit: "Sqm", quantity: "100", rate: "100", gstRate: "18" }] });
    await cpos.clientPoAction(sa, cpo.id, "submit", { version: 1 });
    const lineId = (await cpos.getClientPo(sa, cpo.id)).cpo.lines[0]!.id;
    const claim = (qty: string) => raBills.createRaBill(sa, { clientPoId: cpo.id, billDate: "2026-12-05", periodFrom: "2026-12-01", periodTo: "2026-12-05", lines: [{ clientPoLineId: lineId, claimedQty: qty }] });
    const ra1 = await claim("10");
    await issue(ra1.id);
    const net1 = (await bill(ra1.id)).netPayable;
    const ra2 = await claim("5");
    const b2 = await bill(ra2.id);
    expect(b2.statement.previousOutstanding).toBe(net1);
    expect(Number(b2.statement.totalPayable)).toBe(Number(net1) + Number(b2.netPayable));
  });
});
