/**
 * Bulk import of items (with all brands and product photos) from the CSV the Items page imports.
 *
 *   npx tsx --conditions=react-server scripts/firebase/import-items.ts --items <1-items.csv> --photos <folder>            dry run (reads only)
 *   npx tsx --conditions=react-server scripts/firebase/import-items.ts --items <1-items.csv> --photos <folder> --execute  writes
 *
 * Cloud: set GOOGLE_APPLICATION_CREDENTIALS (service-account JSON outside the repo). Emulator: run through
 * scripts/firebase/emulators.mjs exec. Uses the same services as the Items page "Import from Excel" (as the
 * organization's Super Admin): missing brands and items are created, every brand linked, photos added as product
 * images. Idempotent: existing items are left as they are and photos are not uploaded twice.
 * Organization: the only one, or SEED_ORG_ID, or the org of SEED_USER (username / email).
 */
import "dotenv/config";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { adminDb } from "../../src/lib/firebase/admin";
import { parseTsv } from "../../src/lib/tsv";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const EXECUTE = process.argv.includes("--execute");

async function pickOrg(): Promise<string> {
  const orgs = await adminDb().collection("orgs").listDocuments();
  if (process.env.SEED_ORG_ID) return process.env.SEED_ORG_ID;
  const who = process.env.SEED_USER?.trim().toLowerCase();
  if (who) {
    for (const o of orgs) {
      const u = await o.collection("users").where(who.includes("@") ? "email" : "username", "==", who).limit(1).get();
      if (!u.empty) return o.id;
    }
    throw new Error(`no organization has a user "${who}".`);
  }
  if (orgs.length === 1) return orgs[0]!.id;
  throw new Error(`found ${orgs.length} organizations — set SEED_USER (your login) or SEED_ORG_ID.`);
}

async function main() {
  const itemsCsv = arg("items");
  const photoDir = arg("photos");
  if (!itemsCsv || !existsSync(itemsCsv)) throw new Error("--items <path to 1-items.csv> is required.");
  if (photoDir && !existsSync(photoDir)) throw new Error(`photo folder not found: ${photoDir}`);

  const rows = parseTsv(readFileSync(itemsCsv, "utf8"));
  if (rows[0] && /^item/i.test(rows[0][0] ?? "")) rows.shift();
  const items = rows.map(([name = "", category = "", unit = "", description = "", hsnCode = "", gstRate = "", brands = "", photos = ""]) => ({
    name, category, unit, description: description.slice(0, 1000), hsnCode, gstRate,
    brands: [...new Set(brands.split(/[/,]/).map((b) => b.trim()).filter(Boolean))],
    photos: [...new Set(photos.split(/[;,]/).map((p) => p.trim()).filter(Boolean))],
  }));
  const bad = items.filter((i) => i.name.length < 2 || !i.unit || !i.brands.length);
  if (bad.length) throw new Error(`rows without name / unit / brand: ${bad.map((b) => b.name || "(blank)").join(", ")}`);
  const missingPhotos = items.flatMap((i) => i.photos).filter((p) => !photoDir || !existsSync(join(photoDir, p)));
  if (missingPhotos.length) throw new Error(`photo files not found: ${[...new Set(missingPhotos)].join(", ")}`);

  const organizationId = await pickOrg();
  const org = adminDb().collection("orgs").doc(organizationId);
  const admins = await org.collection("users").where("roleKey", "==", "SUPER_ADMIN").limit(1).get();
  if (admins.empty) throw new Error("No Super Admin user found.");
  const sa = { id: admins.docs[0]!.id, organizationId, role: "SUPER_ADMIN" as const, permissions: [] as string[] };

  const existingItems = new Set((await org.collection("items").get()).docs.map((d) => String(d.get("name")).toLowerCase()));
  const existingBrands = new Set((await org.collection("brands").get()).docs.map((d) => String(d.get("name")).toLowerCase()));
  const newItems = items.filter((i) => !existingItems.has(i.name.toLowerCase()));
  const newBrands = [...new Set(items.flatMap((i) => i.brands))].filter((b) => !existingBrands.has(b.toLowerCase()));
  console.log(`${process.env.FIRESTORE_EMULATOR_HOST ? "EMULATOR (local test database)" : `LIVE project ${process.env.FIREBASE_PROJECT_ID}`} · organization ${organizationId}`);
  console.log(`CSV: ${items.length} items, ${items.reduce((n, i) => n + i.brands.length, 0)} brand links, ${items.reduce((n, i) => n + i.photos.length, 0)} photos`);
  console.log(`to create: ${newItems.length} items, ${newBrands.length} brands (${newBrands.join(", ") || "none"}); already there: ${items.length - newItems.length} items`);
  if (!EXECUTE) {
    console.log("DRY RUN — nothing written. Add --execute to import.");
    return;
  }

  const { importItems } = await import("../../src/modules/inventory/import.fs");
  const { uploadAttachment } = await import("../../src/modules/documents/attachments.fs");
  const total = { itemsCreated: 0, itemsExisting: 0, brandsCreated: 0, linksCreated: 0, photos: 0, photosSkipped: 0, errors: [] as string[] };
  for (let i = 0; i < items.length; i += 20) {
    const batch = items.slice(i, i + 20);
    const r = await importItems(sa, batch.map(({ photos, ...row }) => ({ ...row, wantsPhotos: photos.length > 0 })));
    total.itemsCreated += r.itemsCreated;
    total.itemsExisting += r.itemsExisting;
    total.brandsCreated += r.brandsCreated;
    total.linksCreated += r.linksCreated;
    total.errors.push(...r.errors);
    for (const it of r.items) {
      const photos = batch.find((b) => b.name === it.name)?.photos ?? [];
      if (!photos.length) continue;
      if (it.hasPhotos) {
        total.photosSkipped += photos.length;
        continue;
      }
      for (const p of photos) {
        try {
          await uploadAttachment(sa, { entityType: "item", entityId: it.id, category: "PRODUCT_IMAGE", fileName: basename(p), bytes: new Uint8Array(readFileSync(join(photoDir!, p))) });
          total.photos++;
        } catch (e) {
          total.errors.push(`${it.name} photo ${p}: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
    console.log(`… ${Math.min(i + 20, items.length)} of ${items.length}`);
  }
  console.log(`done: ${total.itemsCreated} items created, ${total.itemsExisting} already there, ${total.brandsCreated} brands created, ${total.linksCreated} brand links, ${total.photos} photos uploaded, ${total.photosSkipped} photos skipped (item already had photos)`);
  if (total.errors.length) {
    console.log(`NOT imported (${total.errors.length}):\n  ${total.errors.join("\n  ")}`);
    process.exitCode = 1;
  }
}
main().catch((e) => {
  console.error("ERROR:", e instanceof Error ? e.message : e);
  process.exit(1);
});
