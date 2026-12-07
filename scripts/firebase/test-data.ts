/**
 * Temporary test-data tracking + cleanup for the pre-production Firebase project.
 *
 *   npm run testdata -- snapshot              record every Firestore doc path, Auth uid and Storage object now
 *   npm run testdata -- diff                  list what exists now but was not in the baseline (read-only)
 *   npm run testdata -- cleanup               DRY RUN (default): what would be deleted
 *   npm run testdata -- cleanup --execute --confirm=DELETE-TEST-DATA
 *
 * Only items created AFTER the snapshot are ever deleted; baseline documents are never deleted (baseline counters are reset to 0).
 * Refuses to run against a project other than FIREBASE_PROJECT_ID, without a baseline, or once
 * `.test-data/LIVE` exists (create that file the day real employees start — it disables cleanup forever).
 * Prints counts and top-level collection names only — never document contents.
 */
import "dotenv/config";
import { Timestamp } from "firebase-admin/firestore";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { adminAuth, adminBucket, adminDb, firebaseConfig } from "../../src/lib/firebase/admin";

const DIR = process.env.TESTDATA_DIR || ".test-data";
const BASE = `${DIR}/baseline.json`;
/** Fixture accounts only: the temporary cloud Super Admin and test-suite members. A real employee address makes cleanup refuse. */
const TEST_EMAIL = /@(watcon\.test|example\.(com|test))$/i;
type Snap = {
  system?: Record<string, unknown>; project: string; at: string; docs: string[]; uids: string[]; emails?: Record<string, string>; objects: string[] };

async function walk(col: FirebaseFirestore.CollectionReference, out: string[]) {
  for (const ref of await col.listDocuments()) {
    out.push(ref.path);
    for (const sub of await ref.listCollections()) await walk(sub, out);
  }
}
async function capture(): Promise<Snap> {
  const docs: string[] = [];
  for (const c of await adminDb().listCollections()) await walk(c, docs);
  const uids: string[] = [];
  const emails: Record<string, string> = {};
  let page: string | undefined;
  do { const r = await adminAuth().listUsers(1000, page); r.users.forEach((u) => { uids.push(u.uid); emails[u.uid] = u.email ?? ""; }); page = r.pageToken; } while (page);
  const [files] = await adminBucket().getFiles();
  return { project: firebaseConfig().projectId, at: new Date().toISOString(), docs, uids, emails, objects: files.map((f) => f.name) };
}
/** System documents whose CONTENT is part of the baseline (org profile, settings, role grants, rbac meta). */
const SYSTEM = /^orgs\/[^/]+(\/(settings|roles)\/[^/]+|\/meta\/rbac)?$/;
const ser = (v: unknown): unknown => v instanceof Timestamp ? { __ts: [v.seconds, v.nanoseconds] } : Array.isArray(v) ? v.map(ser) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ser(x)])) : v;
const de = (v: unknown): unknown => v && typeof v === "object" && "__ts" in (v as object) ? new Timestamp(...((v as { __ts: [number, number] }).__ts)) : Array.isArray(v) ? v.map(de) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, de(x)])) : v;
async function captureSystem(docs: string[]) {
  const out: Record<string, unknown> = {};
  for (const p of docs.filter((d) => SYSTEM.test(d))) { const snap = await adminDb().doc(p).get(); if (snap.exists) out[p] = ser(snap.data()); }
  return out;
}
const top = (paths: string[]) => paths.reduce<Record<string, number>>((m, p) => { const k = p.split("/").slice(0, 3).join("/").replace(/\/[^/]+$/, "") || p; m[k] = (m[k] ?? 0) + 1; return m; }, {});

async function main() {
  const [cmd = "diff", ...flags] = process.argv.slice(2);
  const cfg = firebaseConfig();
  if (existsSync(`${DIR}/LIVE`)) throw new Error("`.test-data/LIVE` exists — this project holds real data; cleanup is disabled.");
  if ((await adminDb().doc("system/live").get()).exists) throw new Error("Firestore system/live exists — this project holds real data; cleanup is disabled.");
  if (cmd === "snapshot") {
    const s = await capture();
    s.system = await captureSystem(s.docs);
    mkdirSync(DIR, { recursive: true });
    writeFileSync(BASE, JSON.stringify(s));
    console.log(`baseline saved: ${s.docs.length} docs, ${s.uids.length} users, ${s.objects.length} objects (${cfg.projectId})`);
    return;
  }
  if (cmd === "reset-system") {
    // One-off repair: re-create org profile / settings / role grants / rbac meta from the CODE defaults (init), then re-run `snapshot`.
    if (!flags.includes("--confirm=RESET-SYSTEM-DEFAULTS")) throw new Error("add --confirm=RESET-SYSTEM-DEFAULTS");
    const { initializeFirebase } = await import("../../src/lib/firebase/init");
    const db = adminDb();
    const orgs = await db.collection("orgs").listDocuments();
    if (orgs.length !== 1) throw new Error(`expected exactly 1 organization, found ${orgs.length}`);
    const o = orgs[0]!;
    for (const c of ["roles", "settings"]) for (const d of await o.collection(c).listDocuments()) await d.delete();
    await o.collection("meta").doc("rbac").delete();
    const now = Timestamp.now();
    await o.set({ name: process.env.TESTDATA_ORG_NAME || "WATCON", legalName: null, address: null, phone: null, email: null, logoDataUrl: null, createdAt: now, updatedAt: now });
    const r = await initializeFirebase({ orgName: "WATCON", admin: null });
    console.log(`system defaults restored: roles ${r.rolesCreated.length}, settings ${r.settingsCreated ? "created" : "present"}`);
    return;
  }
  if (!existsSync(BASE)) throw new Error("No baseline — run `snapshot` first (while the project is still empty).");
  const base: Snap = JSON.parse(readFileSync(BASE, "utf8"));
  if (base.project !== cfg.projectId) throw new Error("Baseline belongs to a different project — refusing.");
  const now = await capture();
  const bd = new Set(base.docs), bu = new Set(base.uids), bo = new Set(base.objects);
  const docs = now.docs.filter((p) => !bd.has(p)), uids = now.uids.filter((u) => !bu.has(u)), objects = now.objects.filter((o) => !bo.has(o));
  console.log(`new since ${base.at}: ${docs.length} docs, ${uids.length} users, ${objects.length} objects`);
  console.log("by collection:", JSON.stringify(top(docs)));
  if (cmd === "diff") return;
  if (cmd !== "cleanup") throw new Error("unknown command");
  // Manifest first (audit trail), then safety checks on what is about to go.
  mkdirSync(DIR, { recursive: true });
  const manifest = `${DIR}/manifest-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  const emailOf = (u: string) => now.emails?.[u] ?? "";
  writeFileSync(manifest, JSON.stringify({ project: cfg.projectId, docs, uids, emails: uids.map(emailOf), objects }));
  const foreign = uids.filter((u) => !TEST_EMAIL.test(emailOf(u)));
  if (foreign.length) throw new Error(`Refusing: ${foreign.length} user(s) to delete do not look like test fixtures (not @watcon.test / @example.*). Manifest: ${manifest}`);
  console.log(`manifest written: ${manifest}`);
  if (!flags.includes("--execute") || !flags.includes("--confirm=DELETE-TEST-DATA")) { console.log("DRY RUN — nothing deleted."); return; }
  const db = adminDb();
  for (let i = 0; i < docs.length; i += 400) { const b = db.batch(); docs.slice(i, i + 400).forEach((p) => b.delete(db.doc(p))); await b.commit(); }
  for (let i = 0; i < uids.length; i += 1000) await adminAuth().deleteUsers(uids.slice(i, i + 1000));
  for (const o of objects) await adminBucket().file(o).delete({ ignoreNotFound: true });
  // Document numbering: counters that existed at the baseline were created at 0 by `init`; tests advanced them. Put them back so the
  // first real project / SO / PO is number 1. (Counters created later are in `docs` above and were deleted.)
  const counters = base.docs.filter((p) => /^orgs\/[^/]+\/counters\/[^/]+$/.test(p));
  for (let i = 0; i < counters.length; i += 400) { const b = db.batch(); counters.slice(i, i + 400).forEach((p) => b.set(db.doc(p), { value: 0 }, { merge: true })); await b.commit(); }
  console.log(`reset ${counters.length} baseline counters to 0`);
  // System documents (org profile, settings, role grants) go back to their baseline content: tests may have edited them.
  const sys = Object.entries(base.system ?? {});
  for (const [p, data] of sys) await db.doc(p).set(de(data) as FirebaseFirestore.DocumentData);
  console.log(`restored ${sys.length} system documents to baseline content`);
  console.log("cleanup complete. Re-run `diff` — expect 0 / 0 / 0.");
}
main().catch((e) => { console.error("ERROR:", e instanceof Error ? e.message : e); process.exit(1); });
