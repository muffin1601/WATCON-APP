import { z } from "zod";
import { addMoney, cmpMoney, pctOf, qtyTimesRate, subMoney, cmpQty, subQty } from "@/lib/money";
import { dateString, optionalText, uuid } from "@/lib/validations/common";
import { optMoney, optPct, qtyOrZero } from "@/modules/commercial/pricing";
import type { SoLinePosition } from "./so-running-bill.types";

export const soRunningBillSchema = z.object({
  soId: uuid,
  billDate: dateString.optional(),
  periodFrom: dateString.optional(),
  periodTo: dateString.optional(),
  isFinal: z.boolean().default(false),
  retentionPct: optPct,
  /** Empty = automatic (advance received × share of the order billed now; all of it on the final bill). */
  advanceRecovery: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim())).pipe(z.union([z.null(), z.string().regex(/^\d{1,14}(\.\d{1,2})?$/, "Amount: up to 2 decimals.")])),
  /** Advance recovery as a % of this bill's value (before GST); takes precedence over a ₹ amount. Empty = not used. */
  advanceRecoveryPct: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === "" ? null : String(v).trim())).pipe(z.union([z.null(), z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, "Percent: up to 2 decimals.").refine((x) => Number(x) <= 100, "At most 100%.")])),
  otherDeductions: optMoney,
  deductionNotes: optionalText("Deduction notes", 1000),
  remarks: optionalText("Remarks", 2000),
  /** Optional overrides; omitted lines use the default (material: all unbilled delivered qty; services: 0, or the rest on a final bill). */
  lines: z.array(z.object({ soLineId: uuid, claimedQty: qtyOrZero })).max(500).optional(),
  /** Payment-term instalments due now that are NOT to be claimed on this bill (their keys). */
  skipTerms: z.array(z.string().max(200)).max(1000).optional(),
});

/**
 * Final bill: material billed on earlier bills that never fully reached the site (damage or shortage recorded
 * after it was billed — dispatch-based billing) is credited back at the order rate plus GST through a GST credit
 * note, raised and applied automatically when the final bill's invoice is issued. Only the excess of billed over
 * delivered counts; nothing is credited twice because later bills cannot follow a final bill.
 */
export function shortageCredit(pos: SoLinePosition[]) {
  const over = pos.filter((p) => p.kind === "MATERIAL" && cmpQty(p.billed, p.delivered) > 0).map((p) => {
    const qty = subQty(p.billed, p.delivered);
    const taxable = qtyTimesRate(qty, p.rate);
    return { p, qty, taxable, total: addMoney(taxable, pctOf(taxable, p.gstRate)) };
  });
  // A credit note carries one GST rate: one group per rate.
  const byRate = new Map<string, string>();
  for (const o of over) byRate.set(o.p.gstRate, addMoney(byRate.get(o.p.gstRate) ?? "0.00", o.taxable));
  const groups = [...byRate].map(([gstRate, taxable]) => ({ gstRate, taxable }));
  const amount = addMoney("0.00", ...groups.map((g) => addMoney(g.taxable, pctOf(g.taxable, g.gstRate))));
  const note = over.length ? `Shortage / damage credit (GST credit note on invoicing): ${over.map((o) => `line ${o.p.lineNo} ${o.p.description} ${o.qty} ${o.p.unit} billed but not delivered = ₹${o.total} incl. GST`).join("; ")}.` : null;
  return { amount, note, groups };
}

/** Previous outstanding + this bill − the GST credit note a final bill raises for shortage / damage. */
export const totalPayable = (previousOutstanding: string, netPayable: string, shortageCredit = "0") => subMoney(addMoney(previousOutstanding, netPayable), shortageCredit);
