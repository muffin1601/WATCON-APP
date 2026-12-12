/**
 * Clears ALL business data from the installation's organization so real data can be entered from scratch.
 *
 *   Dry run (default — counts only, deletes nothing):
 *     npm run firebase:reset-data -- --production
 *   Delete for real (owner approval; cannot be undone):
 *     RESET_CONFIRM=watcon-app-8779f npm run firebase:reset-data -- --production --execute
 *
 * KEPT: the company record, roles & permissions, settings, users / logins / sessions, departments (users belong to
 *       them), the employee & department code counters, company branding images in Storage.
 * DELETED: projects, tasks, parties, items, brands, locations, stock, planning, purchases, GRNs, challans, supplier
 *       bills, quotations, client POs, sales orders, running bills, invoice records, payments, notes, attachments
 *       (Firestore + Storage files), notifications, audit log, read models, and all other document/code counters
 *       (they restart at 1). System stock locations and counters are then recreated by the normal init routine.
 */
import "dotenv/config";
import { PRODUCTION_PROJECT_ID, serverFirebaseConfig } from "../../src/lib/firebase/config";
import { adminBucket, adminDb } from "../../src/lib/firebase/admin";
import { initializeFirebase } from "../../src/lib/firebase/init";
import { COL, TOP, orgPath } from "../../src/lib/firebase/paths";

const KEEP_COLLECTIONS = new Set<string>([COL.users, COL.roles, COL.sessions, COL.settings, COL.departments, "meta"]);
/** Handled one document at a time below (partly kept). */
const PARTIAL = new Set<string>([COL.counters, COL.uniques]);
const KEEP_COUNTERS = new Set(["CODE_EMPLOYEE__ALL", "CODE_DEPARTMENT__ALL"]);
const KEEP_UNIQUE_KINDS = new Set(["department_name"]);

async function main() {
  const production = process.argv.includes("--production");
  const execute = process.argv.includes("--execute");
  const cfg = serverFirebaseConfig();
  if (!cfg.emulators) {
    if (!production) throw new Error("Refusing to touch a real Firebase project without --production.");
    if (execute && (process.env.RESET_CONFIRM !== PRODUCTION_PROJECT_ID || cfg.projectId !== PRODUCTION_PROJECT_ID)) {
      throw new Error(`Deleting requires RESET_CONFIRM=${PRODUCTION_PROJECT_ID}.`);
    }
  }
  const db = adminDb();
  const orgId = (await db.collection(TOP.system).doc("bootstrap").get()).get("orgId") as string | undefined;
  if (!orgId) throw new Error("No organization found (system/bootstrap has no orgId).");
  const org = db.doc(orgPath(orgId));
  const orgName = ((await org.get()).get("name") as string | undefined) ?? "Company";
  console.log(`Project: ${cfg.projectId}${cfg.emulators ? " (emulator)" : ""} · Organization: ${orgName}`);
  console.log(execute ? "MODE: DELETE" : "MODE: dry run (nothing is deleted)");

  const others = (await db.collection("orgs").listDocuments()).filter((d) => d.id !== orgId);
  if (others.length) console.log(`Note: ${others.length} other organization(s) exist (test data); they are not touched.`);

  const subs = await org.listCollections();
  const deleted: string[] = [];
  for (const c of subs) {
    if (KEEP_COLLECTIONS.has(c.id)) {
      console.log(`  keep   ${c.id}\t${(await c.count().get()).data().count}`);
      continue;
    }
    if (PARTIAL.has(c.id)) continue;
    const n = (await c.count().get()).data().count;
    console.log(`  delete ${c.id}\t${n}`);
    deleted.push(c.id);
    if (execute) await db.recursiveDelete(c);
  }

  // Counters: keep employee / department codes so new users never reuse a code.
  const counters = await org.collection(COL.counters).get();
  const dropCounters = counters.docs.filter((d) => !KEEP_COUNTERS.has(d.id));
  console.log(`  reset  ${COL.counters}\t${dropCounters.length} of ${counters.size} (kept: ${[...KEEP_COUNTERS].join(", ")})`);
  // Uniqueness guards: keep only those of kept records (department names).
  const uniques = await org.collection(COL.uniques).get();
  const dropUniques = uniques.docs.filter((d) => !KEEP_UNIQUE_KINDS.has(String(d.get("kind") ?? "")));
  console.log(`  delete ${COL.uniques}\t${dropUniques.length} of ${uniques.size}`);

  const bucket = adminBucket();
  const [files] = await bucket.getFiles({ prefix: `${orgPath(orgId)}/` });
  const dropFiles = files.filter((f) => !f.name.startsWith(`${orgPath(orgId)}/branding/`));
  console.log(`  delete storage files\t${dropFiles.length} of ${files.length} (branding kept)`);

  if (!execute) {
    console.log("\nDry run finished. Nothing was deleted.");
    return;
  }

  const writer = db.bulkWriter();
  for (const d of [...dropCounters, ...dropUniques]) writer.delete(d.ref);
  await writer.close();
  for (const f of dropFiles) await f.delete({ ignoreNotFound: true });

  // Invalidate the app's in-memory caches for everything removed.
  const bump = Object.fromEntries([...deleted, COL.counters, COL.uniques].map((c) => [c, Date.now()]));
  await org.collection("meta").doc("versions").set(bump, { merge: true });

  // Recreate counters at 0 and the system stock locations; roles / settings are left as they are.
  const r = await initializeFirebase({ orgName, admin: null });
  console.log(`\nDone. Counters recreated: ${r.countersCreated}. System stock locations recreated.`);
  console.log("Restart the app (or redeploy) so no server keeps old data in memory.");
}

main().catch((e) => {
  console.error(`Reset failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
