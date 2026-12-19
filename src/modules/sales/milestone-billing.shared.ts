import { addMoney, cmpMoney, divRound, fmtMoney, money, subMoney } from "@/lib/money";
import { dec2 } from "@/modules/commercial/core";
import { TRIGGERS, type Trigger } from "@/modules/commercial/payment-terms";
import { todayString } from "@/modules/inventory/serialize";
import type { SoForBilling } from "./milestone-billing.types";

const ACTIVE_SO = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"];


/** Share of the material on the order delivered to the client (net of returns, by line value). */
function deliveredFraction(so: SoForBilling): { num: bigint; den: bigint } {
  let num = BigInt(0);
  let den = BigInt(0);
  for (const l of so.lines) {
    if (!l.itemBrandId) continue;
    const taxable = money(l.taxable.toFixed(2));
    const qty = Number(l.quantity);
    if (qty <= 0) continue;
    const net = Math.min(Math.max(Number(l.deliveredQty) - Number(l.returnedQty), 0), qty);
    den += taxable;
    num += divRound(taxable * BigInt(Math.round(net * 1000)), BigInt(Math.round(qty * 1000)));
  }
  return { num, den };
}

function eligibleFor(m: SoForBilling["milestones"][number], so: SoForBilling, frac: { num: bigint; den: bigint }): { amount: string; reason: string } {
  const amt = dec2(m.amount);
  if (m.achievedAt) return { amount: amt, reason: "Confirmed as reached" };
  if (!ACTIVE_SO.includes(so.status)) return { amount: "0.00", reason: "Order not approved yet" };
  switch (m.trigger as Trigger) {
    case "ADVANCE":
    case "ON_ORDER":
      return { amount: amt, reason: "Due on order approval" };
    case "ON_DELIVERY":
    case "NET_DAYS": {
      if (frac.den === BigInt(0)) return { amount: so.status === "FULFILLED" ? amt : "0.00", reason: so.status === "FULFILLED" ? "Order fully delivered" : "Becomes due as material is delivered" };
      const e = divRound(money(amt) * frac.num, frac.den);
      return { amount: fmtMoney(e), reason: `${Math.round(Number((frac.num * BigInt(10000)) / frac.den) / 100)}% delivered` };
    }
    case "ON_DATE":
      return m.dueDate && m.dueDate.toISOString().slice(0, 10) <= todayString() ? { amount: amt, reason: "Due date reached" } : { amount: "0.00", reason: m.dueDate ? `Due on ${m.dueDate.toISOString().slice(0, 10)}` : "No date set" };
    default:
      return { amount: "0.00", reason: "Confirm when reached" };
  }
}

export function summarise(so: SoForBilling, received: string) {
  const frac = deliveredFraction(so);
  let left = received;
  const milestones = [...so.milestones]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((m) => {
      const amt = dec2(m.amount);
      const el = eligibleFor(m, so, frac);
      // Money received covers the milestones in order.
      const got = cmpMoney(left, amt) >= 0 ? amt : cmpMoney(left, "0") > 0 ? left : "0.00";
      left = subMoney(left, got);
      const dueNow = cmpMoney(subMoney(el.amount, got), "0") > 0 ? subMoney(el.amount, got) : "0.00";
      return {
        id: m.id,
        label: m.label,
        basis: m.basis,
        percent: m.percent?.toFixed(4).replace(/\.?0+$/, "") ?? null,
        amount: amt,
        trigger: m.trigger,
        scope: (m as { scope?: string }).scope === "TOTAL" ? "TOTAL" : "PER_ITEM",
        triggerLabel: TRIGGERS[m.trigger as Trigger] ?? m.trigger,
        dueDate: m.dueDate?.toISOString().slice(0, 10) ?? null,
        days: m.days,
        note: m.note,
        achievedAt: m.achievedAt?.toISOString() ?? null,
        eligible: el.amount,
        eligibleReason: el.reason,
        received: got,
        dueNow,
        state: cmpMoney(got, amt) >= 0 ? "PAID" : cmpMoney(got, "0") > 0 ? "PART_PAID" : cmpMoney(el.amount, "0") > 0 ? "DUE" : "NOT_DUE",
      };
    });
  const contract = dec2(so.total);
  return {
    contractValue: contract,
    eligible: addMoney(...milestones.map((m) => m.eligible)),
    received,
    dueNow: addMoney(...milestones.map((m) => m.dueNow)),
    remaining: cmpMoney(subMoney(contract, received), "0") > 0 ? subMoney(contract, received) : "0.00",
    milestones,
  };
}
