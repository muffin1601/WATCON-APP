import "server-only";
import { z } from "zod";
import { ConflictError } from "@/lib/errors";
import { COL } from "@/lib/firebase/paths";
import { col, listAll, lower } from "@/lib/firebase/store";
import type { Actor } from "@/lib/permissions/definitions";
import { requirePermission } from "@/modules/commercial/core";
import { createBrand, createItem, linkBrand } from "./service";

/** One item row from Excel: brands written as on a BOQ ("Pentair / Wibi"), all of them get linked. */
const rowSchema = z.object({
  name: z.string().trim().min(2).max(120),
  category: z.string().trim().max(60).optional().default(""),
  unit: z.string().trim().min(1).max(20),
  description: z.string().trim().max(1000).optional().default(""),
  hsnCode: z.string().trim().max(20).optional().default(""),
  gstRate: z.string().trim().max(6).optional().default(""),
  brands: z.array(z.string().trim().min(1).max(80)).min(1).max(10),
  /** The browser has photos for this item: tell it whether the item already has product images. */
  wantsPhotos: z.boolean().optional().default(false),
});
export const importRowsSchema = z.array(rowSchema).min(1).max(25);
export type ImportItemRow = z.input<typeof rowSchema>;
export type ImportResult = { itemsCreated: number; itemsExisting: number; brandsCreated: number; linksCreated: number; errors: string[]; items: { name: string; id: string; hasPhotos: boolean }[] };

/** Whether the item already has a product image (so a repeated import does not upload the photos twice). */
async function hasProductImage(orgId: string, itemId: string): Promise<boolean> {
  const snap = await col(orgId, COL.attachments).where("entityType", "==", "item").where("entityId", "==", itemId).where("deleted", "==", false).orderBy("createdAt", "desc").limit(20).get();
  return snap.docs.some((d) => d.get("category") === "PRODUCT_IMAGE");
}

/**
 * Creates missing brands and items (matched by name, case-insensitive) and links every listed brand.
 * Existing items are left as they are — only missing brand links are added. Safe to run again.
 * Sent in small batches by the browser so no single request runs long.
 */
export async function importItems(actor: Actor, input: unknown): Promise<ImportResult> {
  requirePermission(actor, "items.manage");
  const rows = importRowsSchema.parse(input);
  const orgId = actor.organizationId;
  const [items, brands, links] = await Promise.all([listAll(orgId, COL.items), listAll(orgId, COL.brands), listAll(orgId, COL.itemBrands)]);
  const itemByName = new Map(items.map((i) => [lower(i.name), i.id as string]));
  const brandByName = new Map(brands.map((b) => [lower(b.name), b.id as string]));
  const linked = new Set(links.map((l) => `${l.itemId}:${l.brandId}`));
  const r: ImportResult = { itemsCreated: 0, itemsExisting: 0, brandsCreated: 0, linksCreated: 0, errors: [], items: [] };
  for (const row of rows) {
    try {
      let itemId = itemByName.get(lower(row.name));
      const existed = !!itemId;
      if (itemId) r.itemsExisting++;
      else {
        itemId = (await createItem(actor, { code: "", name: row.name, category: row.category || null, unit: row.unit, description: row.description || null, hsnCode: row.hsnCode || null, gstRate: row.gstRate.replace("%", "") || null, status: "ACTIVE" })).id;
        itemByName.set(lower(row.name), itemId);
        r.itemsCreated++;
      }
      for (const name of row.brands) {
        let brandId = brandByName.get(lower(name));
        if (!brandId) {
          brandId = (await createBrand(actor, { name })).id;
          brandByName.set(lower(name), brandId);
          r.brandsCreated++;
        }
        if (linked.has(`${itemId}:${brandId}`)) continue;
        try {
          await linkBrand(actor, { itemId, brandId });
          r.linksCreated++;
        } catch (e) {
          if (!(e instanceof ConflictError)) throw e;
        }
        linked.add(`${itemId}:${brandId}`);
      }
      r.items.push({ name: row.name, id: itemId, hasPhotos: row.wantsPhotos && existed ? await hasProductImage(orgId, itemId) : false });
    } catch (e) {
      r.errors.push(`${row.name}: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
  return r;
}
