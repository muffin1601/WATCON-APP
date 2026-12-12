"use server";

import { z } from "zod";
import { runAction } from "@/lib/actions";
import { ValidationError } from "@/lib/errors";
import { importItems } from "./import.fs";
import { itemBrandOptions } from "./locations";
import { createBrand, createItem, linkBrand, listBrandOptions, postStockMovement, setBrandStatus, setItemStatus, unlinkBrand, updateBrand, updateItem } from "./service";

const INVENTORY = ["/items", "/brands", "/stock"];
const status = (s: string) => (s === "ACTIVE" ? "ACTIVE" : "INACTIVE");

export async function createItemAction(input: unknown) {
  return runAction(async (actor) => ({ id: (await createItem(actor, input)).id }), INVENTORY);
}

export async function updateItemAction(id: string, input: unknown) {
  return runAction(async (actor) => ({ id: (await updateItem(actor, String(id), input)).id }), INVENTORY);
}

export async function setItemStatusAction(id: string, s: "ACTIVE" | "INACTIVE") {
  return runAction(async (actor) => {
    await setItemStatus(actor, String(id), status(s));
  }, INVENTORY);
}

export async function createBrandAction(input: unknown) {
  return runAction(async (actor) => ({ id: (await createBrand(actor, input)).id }), INVENTORY);
}

export async function updateBrandAction(id: string, input: unknown) {
  return runAction(async (actor) => ({ id: (await updateBrand(actor, String(id), input)).id }), INVENTORY);
}

export async function setBrandStatusAction(id: string, s: "ACTIVE" | "INACTIVE") {
  return runAction(async (actor) => {
    await setBrandStatus(actor, String(id), status(s));
  }, INVENTORY);
}

export async function linkBrandAction(input: unknown) {
  return runAction(async (actor) => ({ id: (await linkBrand(actor, input)).id }), INVENTORY);
}

export async function unlinkBrandAction(itemBrandId: string) {
  return runAction(async (actor) => {
    await unlinkBrand(actor, String(itemBrandId));
  }, INVENTORY);
}

/** Bulk import from Excel (a batch of up to 25 rows): missing brands and items are created, all brands linked. */
export async function importItemsAction(rows: unknown) {
  return runAction(async (actor) => importItems(actor, rows), INVENTORY);
}

/** Active brands for the quick "add item" dialog on order lines. */
export async function brandChoicesAction() {
  return runAction(async (actor) => (await listBrandOptions(actor)).filter((b) => b.status === "ACTIVE").map((b) => ({ id: b.id, name: b.name })));
}

const quickAddSchema = z.object({
  itemId: z.string().uuid().nullable().optional(),
  itemName: z.string().trim().max(120).optional(),
  unit: z.string().trim().max(20).optional(),
  category: z.string().trim().max(60).optional(),
  brandId: z.string().uuid().nullable().optional(),
  brandName: z.string().trim().max(80).optional(),
});

/**
 * Quick add from an order line: an existing or new item + an existing or new brand, linked, in one step.
 * Returns the new item – brand choice so the line can select it at once. Uses the normal master services
 * (permissions, unique names, codes); a retry after a partial failure simply picks the item / brand that now exist.
 */
export async function quickAddItemBrandAction(input: unknown) {
  return runAction(async (actor) => {
    const d = quickAddSchema.parse(input ?? {});
    if (!d.itemId && !d.itemName) throw new ValidationError("Enter the item name.", { itemName: "Required." });
    if (!d.itemId && !d.unit) throw new ValidationError("Enter the unit.", { unit: "Required." });
    if (!d.brandId && !d.brandName) throw new ValidationError("Pick or type the brand.", { brandId: "Required." });
    const itemId = d.itemId ?? (await createItem(actor, { code: "", name: d.itemName, unit: d.unit, category: d.category || null, status: "ACTIVE" })).id;
    const brandId = d.brandId ?? (await createBrand(actor, { name: d.brandName })).id;
    const link = await linkBrand(actor, { itemId, brandId });
    const opt = (await itemBrandOptions(actor)).find((o) => o.id === link.id);
    if (!opt) throw new ValidationError("The item was added but could not be loaded — refresh the page.");
    return opt;
  }, ["/items", "/brands"]);
}

/** Manual stock change: `input` (JSON) + mandatory `evidence` file in one FormData. */
export async function postStockMovementAction(form: FormData) {
  return runAction(async (actor) => {
    let input: unknown = {};
    try {
      input = JSON.parse(String(form.get("input") ?? "{}"));
    } catch {
      input = {};
    }
    const file = form.get("evidence");
    const evidence = file instanceof File && file.size > 0 ? { fileName: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : null;
    const { txn, duplicate } = await postStockMovement(actor, input, evidence);
    return { id: txn.id, code: txn.code, balanceAfter: txn.balanceAfter, duplicate };
  }, INVENTORY);
}
