import { describe, expect, it } from "vitest";
import { lineAmounts, addMoney } from "@/lib/money";
import { BUILT_IN_TEMPLATES, computeMilestones } from "@/modules/commercial/payment-terms";
import { orderInstallAmount } from "@/modules/sales/sales-order.shared";

/** Watcon Rev-3 BOQ, Nijhawan Farm House: 3 parts, 18% discount, installation @12% on the total after discount. */
const parts = [
  { quantity: "1", rate: "8533016", discountPct: "18" }, // Swimming Pool
  { quantity: "6", rate: "70000", discountPct: "18" }, // SS Bar Stool
  { quantity: "1", rate: "2148867", discountPct: "18" }, // Water Body
];

describe("sales order parts, order discount and order-level installation", () => {
  it("matches the quotation summary to the paisa", () => {
    const after = addMoney("0.00", ...parts.map((l) => lineAmounts({ qty: l.quantity, rate: l.rate, discountPct: l.discountPct, gstRate: "0" }, "INTER").taxable));
    expect(after).toBe("9103544.06");
    const install = orderInstallAmount(parts, "12");
    expect(install).toBe("1092425.29");
    expect(addMoney(after, install)).toBe("10195969.35");
  });

  it("ignores the installation line itself when working out its base", () => {
    expect(orderInstallAmount([...parts, { quantity: "1", rate: "1092425.29", discountPct: "0", installBasis: "ORDER_PERCENT" }], "12")).toBe("1092425.29");
  });

  it("30 / 20 / 40 / 10 of the grand total", () => {
    const t = BUILT_IN_TEMPLATES.find((x) => x.key === "30-20-40-10")!;
    expect(t.milestones.map((m) => m.trigger)).toEqual(["ADVANCE", "ON_DRAWINGS", "ON_DELIVERY", "ON_INSTALLATION"]);
    const r = computeMilestones("10195969.35", t.milestones);
    expect(r.rows.map((x) => x.amount)).toEqual(["3058790.81", "2039193.87", "4078387.74", "1019596.93"]);
    expect(r.amountSum).toBe("10195969.35");
  });
});
