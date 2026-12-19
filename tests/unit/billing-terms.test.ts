import { describe, expect, it } from "vitest";
import { termClaims, termKey, termLineText, type TermMilestone, type TermSo } from "@/modules/sales/billing-terms";

/** Pump ₹1,00,000 + Pipes ₹50,000 (material) + Installation ₹20,000; all 18% GST. */
const so = (milestones: TermMilestone[], delivered: { pump?: string; pipes?: string } = {}): TermSo => ({
  total: "200600.00",
  lines: [
    { id: "pump", lineNo: 1, kind: "MATERIAL", description: "Pump", taxable: "100000.00", quantity: "2", deliveredQty: delivered.pump ?? "0", gstRate: "18" },
    { id: "pipes", lineNo: 2, kind: "MATERIAL", description: "Pipes", taxable: "50000.00", quantity: "100", deliveredQty: delivered.pipes ?? "0", gstRate: "18" },
    { id: "inst", lineNo: 3, kind: "INSTALLATION", description: "Installation", taxable: "20000.00", quantity: "1", deliveredQty: "0", gstRate: "18" },
  ],
  milestones,
});
const m = (over: Partial<TermMilestone>): TermMilestone => ({ id: "m1", label: "Advance", basis: "PERCENT", percent: "30", amount: "0", trigger: "ADVANCE", scope: "PER_ITEM", achieved: false, dueDate: null, ...over });
const today = "2026-12-19";
const amounts = (cs: ReturnType<typeof termClaims>) => cs.map((c) => [c.soLineId ?? c.description, c.claimable]);

describe("payment-term claims", () => {
  it("advance per item: the term's % of every line, due on approval", () => {
    expect(amounts(termClaims(so([m({})]), new Map(), { today }))).toEqual([["pump", "30000.00"], ["pipes", "15000.00"], ["inst", "6000.00"]]);
  });

  it("advance on total: one line for the % of the order value", () => {
    const cs = termClaims(so([m({ scope: "TOTAL" })]), new Map(), { today });
    expect(amounts(cs)).toEqual([["Order value", "51000.00"]]);
    expect(termLineText(cs[0]!)).toBe("Advance 30% of order value");
  });

  it("on delivery: material lines by their own delivered share, services by the order's", () => {
    const cs = termClaims(so([m({ id: "d", label: "On delivery", percent: "60", trigger: "ON_DELIVERY" })], { pump: "2", pipes: "0" }), new Map(), { today });
    // Pump fully delivered (60% of 1,00,000); pipes not yet; installation follows 2/3 of the material value delivered.
    expect(amounts(cs)).toEqual([["pump", "60000.00"], ["pipes", "0.00"], ["inst", "8000.00"]]);
    expect(cs[0]!.reason).toBe("100% delivered");
  });

  it("event terms wait until marked reached; claims are cumulative minus what was billed", () => {
    const inst = m({ id: "i", label: "On installation", percent: "10", trigger: "ON_INSTALLATION", scope: "TOTAL" });
    expect(termClaims(so([inst]), new Map(), { today })[0]!.claimable).toBe("0.00");
    const reached = termClaims(so([{ ...inst, achieved: true }]), new Map([[termKey("i", null, "18"), "5000.00"]]), { today });
    expect(reached[0]).toMatchObject({ due: "17000.00", claimed: "5000.00", claimable: "12000.00" });
  });

  it("a fixed-amount term becomes its share of the order; on total it splits by GST rate", () => {
    const base = so([m({ basis: "AMOUNT", amount: "20060.00", percent: null, scope: "TOTAL" })]);
    base.lines[2] = { ...base.lines[2]!, gstRate: "12" };
    const cs = termClaims(base, new Map(), { today });
    expect(cs.map((c) => [c.description, c.pct, c.claimable])).toEqual([["Order value at GST 18%", "10", "15000.00"], ["Order value at GST 12%", "10", "2000.00"]]);
  });

  it("final bill claims whatever is left of every term", () => {
    const d = m({ id: "d", percent: "70", trigger: "ON_DELIVERY" });
    const cs = termClaims(so([d]), new Map([[termKey("d", "pump", "18"), "70000.00"]]), { today, final: true });
    expect(amounts(cs)).toEqual([["pump", "0.00"], ["pipes", "35000.00"], ["inst", "14000.00"]]);
  });
});
