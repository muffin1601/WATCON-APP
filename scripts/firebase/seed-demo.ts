/**
 * Demo / test data: items (products) with 1–2 brands each, 4 test projects, 2 demo suppliers.
 *
 *   Emulator:  node scripts/firebase/emulators.mjs exec "npx tsx --conditions=react-server scripts/firebase/seed-demo.ts"
 *   Cloud:     set GOOGLE_APPLICATION_CREDENTIALS (service-account JSON), then
 *              npm run testdata -- snapshot   (only if no baseline yet)
 *              npx tsx --conditions=react-server scripts/firebase/seed-demo.ts
 *              npm run testdata -- cleanup    (later, removes everything created after the baseline)
 *
 * Goes through the same services the screens use, as the organization's Super Admin. Idempotent: re-running skips what exists.
 * On the emulator with an empty database it first initializes an org + a throw-away admin (random password, never printed).
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { adminDb } from "../../src/lib/firebase/admin";

const ITEMS: { name: string; category: string; unit: string; description: string; brands: string[] }[] = [
  { name: "FR PVC Copper Wire 1.5 sqmm", category: "Electrical", unit: "Coil", description: "90 m coil, single core, flame retardant", brands: ["Polycab", "Havells"] },
  { name: "FR PVC Copper Wire 2.5 sqmm", category: "Electrical", unit: "Coil", description: "90 m coil, single core, flame retardant", brands: ["Polycab", "Finolex"] },
  { name: "Armoured Copper Cable 3.5C x 25 sqmm", category: "Electrical", unit: "Mtr", description: "LT XLPE armoured power cable", brands: ["Polycab", "KEI"] },
  { name: "MCB 32A SP", category: "Electrical", unit: "Nos", description: "Single pole miniature circuit breaker, C curve", brands: ["Schneider Electric", "Legrand"] },
  { name: "MCB 63A TP", category: "Electrical", unit: "Nos", description: "Triple pole miniature circuit breaker", brands: ["Siemens", "ABB"] },
  { name: "RCCB 40A 30mA 4P", category: "Electrical", unit: "Nos", description: "Residual current circuit breaker", brands: ["Havells", "Schneider Electric"] },
  { name: "Modular Switch 6A", category: "Electrical", unit: "Nos", description: "One-way modular switch", brands: ["Anchor", "Legrand"] },
  { name: "LED Panel Light 18W", category: "Lighting", unit: "Nos", description: "600 x 600 recessed, cool white", brands: ["Philips", "Crompton"] },
  { name: "LED Batten 20W", category: "Lighting", unit: "Nos", description: "4 ft LED tube batten", brands: ["Syska", "Wipro"] },
  { name: "PVC Conduit Pipe 25 mm", category: "Conduit", unit: "Mtr", description: "ISI heavy duty PVC conduit", brands: ["Precision", "Finolex"] },
  { name: "GI Cable Tray 300 x 50", category: "Conduit", unit: "Mtr", description: "Perforated GI cable tray, 2 mm", brands: ["Profab"] },
  { name: "Ceiling Fan 1200 mm", category: "Appliances", unit: "Nos", description: "Energy-efficient ceiling fan", brands: ["Crompton", "Havells"] },
];
const PROJECTS = [
  { name: "Paridhi Minda", siteAddress: "Minda (full address to be added)" },
  { name: "Siddhu Amritsar", siteAddress: "Amritsar, Punjab" },
  { name: "gk 1 Morpho khemka", siteAddress: "Morpho Khemka (full address to be added)" },
  { name: "Rahul Gupta Noida", siteAddress: "Noida, Uttar Pradesh" },
];
const SUPPLIERS = [
  { name: "Demo Supplier – Electricals", contactPerson: "Demo Contact", city: "Delhi", stateCode: "07", phone: "9000000001", email: "electricals@demo-supplier.example.com", paymentTermsDays: 30 },
  { name: "Demo Supplier – Lighting & Conduits", contactPerson: "Demo Contact", city: "Noida", stateCode: "09", phone: "9000000002", email: "lighting@demo-supplier.example.com", paymentTermsDays: 45 },
];

const isConflict = (e: unknown) => e instanceof Error && /already|exists/i.test(e.message);

async function main() {
  const emulator = !!process.env.FIRESTORE_EMULATOR_HOST;
  const db = adminDb();
  let orgs = await db.collection("orgs").listDocuments();
  if (orgs.length === 0) {
    if (!emulator) throw new Error("No organization found — run `npm run firebase:init` first.");
    const { initializeFirebase } = await import("../../src/lib/firebase/init");
    await initializeFirebase({ orgName: "Demo Co", admin: { name: "Demo Owner", email: "demo@watcon.test", username: "demoowner", password: `Dm${randomBytes(9).toString("base64url")}7a` } });
    orgs = await db.collection("orgs").listDocuments();
  }
  if (orgs.length !== 1) {
    // Several org documents (leftovers of test runs): use SEED_ORG_ID, else the single org recorded in the testdata baseline.
    let want = process.env.SEED_ORG_ID;
    if (!want && existsSync(".test-data/baseline.json")) {
      const ids = [...new Set((JSON.parse(readFileSync(".test-data/baseline.json", "utf8")).docs as string[]).map((d) => /^orgs\/([^/]+)$/.exec(d)?.[1]).filter(Boolean))];
      if (ids.length === 1) want = ids[0];
    }
    if (!want) throw new Error(`found ${orgs.length} organizations — set SEED_ORG_ID to the one to seed.`);
    orgs = orgs.filter((o) => o.id === want);
    if (orgs.length !== 1) throw new Error(`organization ${want} not found.`);
    console.log(`using organization ${want}`);
  }
  const organizationId = orgs[0]!.id;
  const admins = await orgs[0]!.collection("users").where("roleKey", "==", "SUPER_ADMIN").limit(1).get();
  if (admins.empty) throw new Error("No Super Admin user found.");
  const sa = { id: admins.docs[0]!.id, organizationId, role: "SUPER_ADMIN" as const, permissions: [] as string[] };

  const inventory = await import("../../src/modules/inventory/service");
  const projects = await import("../../src/modules/projects/service");
  const parties = await import("../../src/modules/parties/service");

  // Brands
  const brandIds = new Map<string, string>();
  for (const b of (await inventory.listBrandOptions(sa)) as { id: string; name: string }[]) brandIds.set(b.name.toLowerCase(), b.id);
  for (const name of new Set(ITEMS.flatMap((i) => i.brands))) {
    if (brandIds.has(name.toLowerCase())) continue;
    brandIds.set(name.toLowerCase(), (await inventory.createBrand(sa, { name })).id);
  }

  // Items + brand links
  const existing = new Map<string, string>();
  for (const r of ((await inventory.listItems(sa, { pageSize: 100 })) as { rows: { id: string; name: string }[] }).rows) existing.set(r.name.toLowerCase(), r.id);
  let created = 0, linked = 0;
  for (const it of ITEMS) {
    let id = existing.get(it.name.toLowerCase());
    if (!id) { id = (await inventory.createItem(sa, { name: it.name, category: it.category, unit: it.unit, description: it.description })).id; created++; }
    for (const b of it.brands) {
      try { await inventory.linkBrand(sa, { itemId: id, brandId: brandIds.get(b.toLowerCase())! }); linked++; }
      catch (e) { if (!isConflict(e)) throw e; }
    }
  }
  console.log(`items: ${created} created, ${ITEMS.length - created} already present; brand links added: ${linked}`);

  // Projects
  const have = new Set(((await projects.listProjects(sa, { pageSize: 100, archived: "include" })) as { rows: { name: string }[] }).rows.map((p) => p.name.toLowerCase()));
  let pc = 0;
  for (const p of PROJECTS) {
    if (have.has(p.name.toLowerCase())) continue;
    await projects.createProject(sa, { name: p.name, siteAddress: p.siteAddress, description: "Demo project for testing.", priority: "MEDIUM", status: "ACTIVE", managerId: sa.id, memberIds: [] });
    pc++;
  }
  console.log(`projects: ${pc} created, ${PROJECTS.length - pc} already present`);

  // Suppliers
  let sc = 0;
  for (const s of SUPPLIERS) {
    try { await parties.createParty(sa, { ...s, isSupplier: true, isClient: false }); sc++; }
    catch (e) { if (!isConflict(e)) throw e; }
  }
  console.log(`suppliers: ${sc} created, ${SUPPLIERS.length - sc} already present`);
}
main().catch((e) => { console.error("ERROR:", e instanceof Error ? e.message : e); process.exit(1); });
