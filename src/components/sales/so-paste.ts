import type { ItemBrandOpt } from "@/components/commercial/lines-editor";
import { parseTsv } from "@/lib/tsv";
import { newId } from "@/lib/utils";
import type { SoLine } from "./so-form";

/** Column order expected when pasting from Excel (tab-separated, as Excel copies). GST % is optional. */
export const PASTE_COLUMNS = ["Part", "Item", "Brand", "Unit", "Qty", "Rate", "GST % (optional)", "Note (optional)"] as const;

export type PasteResult = { lines: SoLine[]; matched: number; services: number; toPick: number; skipped: { row: number; text: string; reason: string }[] };

const norm = (s: string) => s.toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
/** "1,49,724.00", "₹ 5,040" → "149724.00" / "5040"; anything else → null. */
const num = (s: string) => {
  const t = s.replace(/[₹,\s]/g, "");
  return /^\d+(\.\d+)?$/.test(t) ? t : null;
};
const GST_OK = ["0", "0.25", "3", "5", "12", "18", "28"];

/**
 * Excel rows → order lines. Brand "Service" makes a service line (billed, never planned). Items are matched by
 * item name or code + brand name (brand may be left empty when the item has only one brand). Rows without a
 * numeric quantity (e.g. "RO" rate-only rows) are skipped and listed; a first row with headings is ignored.
 */
export function parseSoPaste(text: string, options: ItemBrandOpt[]): PasteResult {
  const out: PasteResult = { lines: [], matched: 0, services: 0, toPick: 0, skipped: [] };
  parseTsv(text).forEach((cells, i) => {
    const raw = cells.join(" ");
    const [part = "", item = "", brand = "", unit = "", qtyS = "", rateS = "", gstS = "", note = ""] = cells;
    const withNote = (d: string) => (note ? `${d} · ${note}` : d).slice(0, 500);
    const qty = num(qtyS);
    const rate = num(rateS);
    if (!qty || Number(qty) <= 0) {
      if (i === 0 && !num(rateS)) return; // heading row
      out.skipped.push({ row: i + 1, text: item || raw.slice(0, 60), reason: /^ro$/i.test(qtyS) ? "rate only (RO)" : "no quantity" });
      return;
    }
    if (!item) return void out.skipped.push({ row: i + 1, text: raw.slice(0, 60), reason: "no item" });
    if (rate === null) return void out.skipped.push({ row: i + 1, text: item, reason: "no rate" });
    const gstIn = gstS.replace("%", "").trim();
    const gst = (g: string | null | undefined) => (gstIn && GST_OK.includes(String(Number(gstIn))) ? String(Number(gstIn)) : g && GST_OK.includes(String(Number(g))) ? String(Number(g)) : "18");
    const base = { key: newId(), part, quantity: qty, rate, discountPct: "0" };
    if (norm(brand) === "service") {
      out.services++;
      out.lines.push({ ...base, kind: "SERVICE", itemBrandId: null, description: withNote(item), unit: unit || "Job", gstRate: gst(null) });
      return;
    }
    const sameItem = options.filter((o) => norm(o.itemName) === norm(item) || norm(o.itemCode) === norm(item));
    const hit = brand ? sameItem.find((o) => norm(o.brandName) === norm(brand)) : sameItem.length === 1 ? sameItem[0] : undefined;
    if (hit) {
      out.matched++;
      out.lines.push({ ...base, kind: "MATERIAL", itemBrandId: hit.id, description: withNote(`${hit.itemName} – ${hit.brandName}`), unit: unit || hit.unit, hsnSac: hit.hsnCode ?? "", gstRate: gst(hit.gstRate) });
      return;
    }
    out.toPick++;
    const why = !sameItem.length ? "not in the item list" : brand ? `brand “${brand}” not linked to this item` : "item has several brands";
    out.lines.push({ ...base, kind: "MATERIAL", itemBrandId: null, description: withNote(brand ? `${item} – ${brand}` : item), unit, gstRate: gst(null), note: `Pasted: ${why} — pick the material (or “Add new item”).` });
  });
  return out;
}
