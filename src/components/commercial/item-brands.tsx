"use client";

import { useMemo } from "react";
import type { ItemBrandOpt } from "@/components/commercial/lines-editor";
import { Checkbox } from "@/components/ui/checkbox";
import { formatQty } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * Item + allowed brands on a line (Quotation, Client PO, Sales Order): the search lists each item once; every brand
 * linked to the picked item shows as a checkbox and the ticked ones are allowed — any of them may be bought and
 * sent to site. There is no main brand; `itemBrandId` simply mirrors the first ticked one for older code paths.
 */
export type BrandLine = { itemId?: string | null; itemBrandId?: string | null; allowedItemBrandIds?: string[] };

/** Brands ticked on a line (older lines: just their one brand). */
export const allowedOf = (l: BrandLine): string[] => (l.allowedItemBrandIds?.length ? l.allowedItemBrandIds : l.itemBrandId ? [l.itemBrandId] : []);

/** Options grouped by item, the one-row-per-item search list, and a lookup by item–brand id. */
export function useItemBrands(options: ItemBrandOpt[]) {
  return useMemo(() => {
    const brandsByItem = new Map<string, ItemBrandOpt[]>();
    for (const o of options) brandsByItem.set(o.itemId, [...(brandsByItem.get(o.itemId) ?? []), o]);
    const itemChoices = [...brandsByItem.values()].map((bs) => ({ value: bs[0]!.itemId, label: bs[0]!.itemName, hint: `${bs[0]!.itemCode} · ${bs.length === 1 ? bs[0]!.brandName : `${bs.length} brands`}` }));
    const byId = new Map(options.map((o) => [o.id, o]));
    const itemIdOf = (l: BrandLine) => l.itemId ?? (allowedOf(l)[0] ? byId.get(allowedOf(l)[0]!)?.itemId : undefined) ?? null;
    /** Brand names ticked on a line, in ticking order ("Audco (L&T) / Advance"). */
    const brandNames = (l: BrandLine) => allowedOf(l).map((id) => byId.get(id)?.brandName ?? "").filter(Boolean);
    return { brandsByItem, itemChoices, byId, itemIdOf, brandNames };
  }, [options]);
}

/**
 * The line's new item + brands after picking an item. An item with one brand gets it ticked; picking the same item
 * again keeps the ticks; `tick` adds one brand (e.g. just created with "+ Add brand"). `first` is the option to take
 * unit / HSN / GST / description from; `sameItem` tells the caller not to overwrite a typed description.
 */
export function pickItem(l: BrandLine, itemId: string | null, ib: ReturnType<typeof useItemBrands>, tick?: ItemBrandOpt) {
  const known = itemId ? (ib.brandsByItem.get(itemId) ?? []) : [];
  const brands = tick && !known.some((b) => b.id === tick.id) ? [...known, tick] : known;
  const sameItem = !!itemId && itemId === ib.itemIdOf(l);
  const keep = sameItem ? allowedOf(l) : [];
  const allowed = tick ? [...keep.filter((x) => x !== tick.id), tick.id] : keep.length ? keep : brands.length === 1 ? [brands[0]!.id] : [];
  return { patch: { itemId, allowedItemBrandIds: allowed, itemBrandId: allowed[0] ?? null }, first: tick ?? brands[0], sameItem };
}

/** Ticks / unticks one allowed brand; the order of ticking is kept. */
export function toggleBrand(l: BrandLine, id: string, on: boolean) {
  const allowed = on ? [...allowedOf(l).filter((x) => x !== id), id] : allowedOf(l).filter((x) => x !== id);
  return { allowedItemBrandIds: allowed, itemBrandId: allowed[0] ?? null };
}

/** All brands linked to the line's item, as checkboxes; the ticked ones are allowed. */
export function BrandChecks({ line, brands, ticked, error, onToggle, onAddBrand, className }: { line: number; brands: ItemBrandOpt[]; ticked: string[]; error?: string; onToggle: (id: string, on: boolean) => void; onAddBrand?: () => void; className?: string }) {
  const set = new Set(ticked);
  return (
    <div className={cn("mt-1 rounded-md border px-2 py-1.5 text-xs", error ? "border-destructive/60 bg-destructive/5" : "bg-muted/30", className)} role="group" aria-label={`Line ${line + 1} allowed brands`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="font-medium text-muted-foreground">Brands allowed:</span>
        {brands.map((b) => (
          <label key={b.id} className="flex cursor-pointer items-center gap-1.5">
            <Checkbox checked={set.has(b.id)} onCheckedChange={(c) => onToggle(b.id, c === true)} aria-label={`Allow ${b.brandName}`} />
            <span className="font-medium">{b.brandName}</span>
            <span className="text-muted-foreground">· stock {formatQty(b.currentQty)}</span>
          </label>
        ))}
        {onAddBrand && (
          <button type="button" className="text-primary hover:underline" onClick={onAddBrand}>
            + Add brand
          </button>
        )}
      </div>
      {error && <p className="mt-1 text-destructive">{error}</p>}
    </div>
  );
}
