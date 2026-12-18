import { describe, expect, it } from "vitest";
import { addMoney, lineAmounts, subMoney } from "@/lib/money";
import { applyExtraDiscount, orderInstallAmount } from "@/modules/sales/sales-order.shared";

type L = { quantity: string; rate: string; itemDiscountPct?: string; discountPct?: string; installBasis?: string | null };
const valueAfter = (lines: L[], pcts: string[]) =>
  addMoney("0.00", ...lines.map((l, i) => (l.installBasis === "ORDER_PERCENT" ? "0.00" : lineAmounts({ qty: l.quantity, rate: l.rate, discountPct: pcts[i]!, gstRate: "0" }, "INTER").taxable)));

const lines: L[] = [
  { quantity: "1", rate: "8533016", itemDiscountPct: "18" },
  { quantity: "6", rate: "70000", itemDiscountPct: "10" },
  { quantity: "1", rate: "2148867", itemDiscountPct: "0" },
  { quantity: "12", rate: "1234.5", itemDiscountPct: "5" },
];

describe("extra discount on the sales-order total", () => {
  it("does nothing without an extra discount (line discounts as typed)", () => {
    const r = applyExtraDiscount(lines, null);
    expect(r.pcts).toEqual(["18", "10", "0", "5"]);
    expect(r.amount).toBe("0.00");
  });

  it("a % stacks on each line's own discount (10% + 5% = 14.5%)", () => {
    const r = applyExtraDiscount(lines, { mode: "PERCENT", value: "5" });
    expect(r.pcts).toEqual(["22.1", "14.5", "5", "9.75"]);
    expect(r.error).toBeNull();
    expect(subMoney(r.base, valueAfter(lines, r.pcts))).toBe(r.amount);
  });

  it("a ₹ amount comes off as close as 2-decimal line discounts allow, spread across the lines", () => {
    // One 0.01% step on the smallest line (12 × 1,234.50) is ₹1.48, so the amount lands within half of that.
    for (const target of ["25000", "100000", "333333.33", "12345.67"]) {
      const r = applyExtraDiscount(lines, { mode: "AMOUNT", value: target });
      expect(r.error).toBeNull();
      expect(Math.abs(Number(r.amount) - Number(target))).toBeLessThanOrEqual(0.74);
      expect(subMoney(r.base, valueAfter(lines, r.pcts))).toBe(r.amount);
      // Never less than the line's own discount.
      r.pcts.forEach((p, i) => expect(Number(p)).toBeGreaterThanOrEqual(Number(lines[i]!.itemDiscountPct)));
    }
  });

  it("hits round amounts exactly when the lines allow it", () => {
    expect(applyExtraDiscount([{ quantity: "1", rate: "500000" }], { mode: "AMOUNT", value: "25000" }).amount).toBe("25000.00");
  });

  it("refuses more than the order value, or over 100%", () => {
    expect(applyExtraDiscount(lines, { mode: "AMOUNT", value: "999999999" }).error).toMatch(/more than the order value/);
    expect(applyExtraDiscount(lines, { mode: "PERCENT", value: "101" }).error).toMatch(/100% or less/);
  });

  it("leaves the order-level installation line alone; installation is then worked out on the discounted total", () => {
    const withInstall: L[] = [...lines, { quantity: "1", rate: "0", discountPct: "0", installBasis: "ORDER_PERCENT" }];
    const r = applyExtraDiscount(withInstall, { mode: "PERCENT", value: "5" });
    expect(r.pcts[4]).toBe("0");
    const discounted = withInstall.map((l, i) => ({ ...l, discountPct: r.pcts[i]! }));
    const after = valueAfter(lines, r.pcts.slice(0, 4));
    expect(orderInstallAmount(discounted, "12")).toBe((Math.round(Number(after) * 12) / 100).toFixed(2));
  });

  it("ignores half-typed input instead of failing (live preview)", () => {
    const r = applyExtraDiscount([{ quantity: "2.", rate: "", itemDiscountPct: "" }], { mode: "AMOUNT", value: "" });
    expect(r.error).toBeNull();
  });
});
