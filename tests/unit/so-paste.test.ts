import { describe, expect, it } from "vitest";
import type { ItemBrandOpt } from "@/components/commercial/lines-editor";
import { parseSoPaste } from "@/components/sales/so-paste";

const opt = (id: string, itemName: string, brandName: string, unit = "Nos", gstRate: string | null = "18"): ItemBrandOpt => ({ id, itemId: `i-${itemName}`, itemCode: `IT-${id}`, itemName, brandName, unit, currentQty: "0", hsnCode: "8413", gstRate, lastRate: null });
const options = [opt("p1", "Pump 3 HP 20.75 m3/hr", "Pentair"), opt("p2", "Pump 3 HP 20.75 m3/hr", "Wibi"), opt("g1", "Glass Media 25 kg", "Wibi", "Bag"), opt("u63", "uPVC Pipe 10kg – 63 mm", "Supreme", "Mtr")];
const row = (...c: string[]) => c.join("\t");

describe("paste order lines from Excel", () => {
  it("matches items and brands, makes service lines, skips headings and RO rows", () => {
    const text = [
      row("Part", "Item", "Brand", "Unit", "Qty", "Rate"),
      row("Swimming Pool", "pump 3 hp 20.75 M3/HR", "Pentair", "Nos", "3", "1,49,724.00"),
      row("Swimming Pool", "Glass Media 25 kg", "", "", "34", "₹ 5,040"),
      row("Swimming Pool", "Fittings (lump sum)", "Service", "Job", "1", "75000"),
      row("Swimming Pool", "uPVC Pipe 10kg - 25 mm", "Supreme", "Mtr", "RO", "103"),
      row("Water Body", "uPVC Pipe 10kg - 63 mm", "Supreme", "Mtr", "30", "561", "18%"),
      row("Water Body", "Pump 3 HP 20.75 m3/hr", "", "Nos", "2", "149724"),
      row("Water Body", "Arching Jet Nozzle", "Wibi", "Nos", "30", "5500"),
    ].join("\r\n");
    const r = parseSoPaste(text, options);
    expect([r.matched, r.services, r.toPick]).toEqual([3, 1, 2]);
    expect(r.skipped).toEqual([{ row: 5, text: "uPVC Pipe 10kg - 25 mm", reason: "rate only (RO)" }]);
    expect(r.lines.map((l) => [l.part, l.kind, l.itemBrandId, l.quantity, l.rate, l.unit])).toEqual([
      ["Swimming Pool", "MATERIAL", "p1", "3", "149724.00", "Nos"],
      ["Swimming Pool", "MATERIAL", "g1", "34", "5040", "Bag"],
      ["Swimming Pool", "SERVICE", null, "1", "75000", "Job"],
      ["Water Body", "MATERIAL", "u63", "30", "561", "Mtr"],
      ["Water Body", "MATERIAL", null, "2", "149724", "Nos"],
      ["Water Body", "MATERIAL", null, "30", "5500", "Nos"],
    ]);
    expect(r.lines[4]!.note).toMatch(/tick the allowed brands/);
    expect(r.lines[4]!.itemId).toBe("i-Pump 3 HP 20.75 m3/hr"); // item found: the user ticks its brands
    expect(r.lines[5]!.note).toMatch(/not in the item list/);
  });
});

describe("several allowed brands in one cell", () => {
  it("ticks every brand listed as “A / B”", () => {
    const r = parseSoPaste(row("Swimming Pool", "Pump 3 HP 20.75 m3/hr", "Pentair / Wibi", "Nos", "3", "149724"), options);
    expect(r.matched).toBe(1);
    expect(r.lines[0]!.allowedItemBrandIds).toEqual(["p1", "p2"]);
    expect(r.lines[0]!.description).toBe("Pump 3 HP 20.75 m3/hr");
  });

  it("fills the item's description from the item list after its name", () => {
    const withDesc = [...options, { ...opt("n1", "CI NRV - 100 mm", "Advance"), itemDescription: "Non Return Valve" }];
    const r = parseSoPaste(row("Water Body", "CI NRV - 100 mm", "Advance", "Nos", "2", "9000"), withDesc);
    expect(r.lines[0]!.description).toBe("CI NRV - 100 mm\nNon Return Valve");
  });

  it("keeps the brands it knows and says which are not linked", () => {
    const r = parseSoPaste(row("Swimming Pool", "Pump 3 HP 20.75 m3/hr", "Pentair / Kirloskar", "Nos", "3", "149724"), options);
    expect(r.toPick).toBe(1);
    expect(r.lines[0]!.allowedItemBrandIds).toEqual(["p1"]);
    expect(r.lines[0]!.note).toMatch(/“Kirloskar” not linked/);
  });
});

describe("Excel cells", () => {
  it("reads quoted cells with line breaks, tabs and quotes as Excel copies them", async () => {
    const { parseTsv } = await import("@/lib/tsv");
    const text = 'Side Mount Multiport Valve 2"\tNos\r\n"Glass media\nFilter Dia 914 MM"\t"Wall Brush 18"""\r\n\r\n"a\tb"\tlast\r\n';
    expect(parseTsv(text)).toEqual([['Side Mount Multiport Valve 2"', "Nos"], ["Glass media\nFilter Dia 914 MM", 'Wall Brush 18"'], ["a\tb", "last"]]);
  });

  it("reads a CSV file (Excel 'CSV UTF-8': BOM, commas inside quotes, quoted line breaks)", async () => {
    const { parseTsv } = await import("@/lib/tsv");
    const csv = '\uFEFFItem name,Unit,Brands\r\n"Side Mount Multiport Valve 2""",Nos,Pentair / Wibi\r\n"Fittings: flanges, tees\nand elbows",Job,"Supreme, Astral"\r\n';
    expect(parseTsv(csv)).toEqual([["Item name", "Unit", "Brands"], ['Side Mount Multiport Valve 2"', "Nos", "Pentair / Wibi"], ["Fittings: flanges, tees\nand elbows", "Job", "Supreme, Astral"]]);
  });

  it("keeps the note column on the order line", () => {
    const r = parseSoPaste(row("Water Body", "uPVC Pipe 10kg – 63 mm", "Supreme", "Mtr", "30", "561", "", "BOQ 8 · For conduiting"), options);
    expect(r.lines[0]!.description).toBe("uPVC Pipe 10kg – 63 mm · BOQ 8 · For conduiting");
  });
});
