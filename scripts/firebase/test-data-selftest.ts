/**
 * Proves scripts/firebase/test-data.ts on the EMULATORS (demo-watcon): snapshot → mutate → diff → dry run → refuse on a
 * non-fixture user → execute → baseline restored (docs, users, objects, counters), baseline docs preserved.
 *   npm run testdata:selftest
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { adminAuth, adminBucket, adminDb } from "../../src/lib/firebase/admin";
import { initializeFirebase } from "../../src/lib/firebase/init";

const dir = mkdtempSync(path.join(tmpdir(), "testdata-"));
const run = (...a: string[]) => spawnSync("npx", ["tsx", "--conditions=react-server", "scripts/firebase/test-data.ts", ...a], { env: { ...process.env, TESTDATA_DIR: dir }, encoding: "utf8", shell: true });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`); if (!ok) failed++; };

async function main() {
  const r = await initializeFirebase({ orgName: "Selftest", admin: { name: "Admin", email: "admin@watcon.test", username: "admin", password: "Selftest-Pass-2026x" } });
  const org = `orgs/${r.orgId}`;
  const counters = await adminDb().collection(`${org}/counters`).get();
  const counter = counters.docs[0]!.ref;
  const settings = adminDb().doc(`${org}/settings/org`);
  const baselineDocs = (await adminDb().collection(org + "/roles").get()).size;

  check("snapshot", run("snapshot").stdout.includes("baseline saved"));

  await adminDb().doc(`${org}/projects/p1`).set({ name: "temp" });
  await adminDb().doc(`${org}/projects/p1/notes/n1`).set({ x: 1 });
  await adminDb().doc(`${org}/projects/p1/ghost/g1/deep/d1`).set({ x: 1 }); // parent doc g1 does not exist ("missing parent")
  await counter.update({ value: 7 });
  await settings.set({ touchedByTest: true }, { merge: true });
  const u = await adminAuth().createUser({ email: "temp1@watcon.test", password: "Selftest-Pass-2026y" });
  await adminBucket().file("orgs/x/temp.txt").save("hello");

  const diff = run("diff").stdout;
  check("diff sees new docs / user / object", /4 docs, 1 users, 1 objects|[3-9] docs, 1 users, 1 objects/.test(diff), diff.split("\n")[0]);

  const dry = run("cleanup");
  check("dry run deletes nothing", dry.stdout.includes("DRY RUN") && (await adminDb().doc(`${org}/projects/p1`).get()).exists);

  const foreign = await adminAuth().createUser({ email: "real.employee@gmail.com", password: "Selftest-Pass-2026z" });
  const refused = run("cleanup", "--execute", "--confirm=DELETE-TEST-DATA");
  check("refuses when a non-fixture user would be deleted", refused.status !== 0 && /Refusing/.test(refused.stderr) && (await adminDb().doc(`${org}/projects/p1`).get()).exists);
  await adminAuth().deleteUser(foreign.uid);

  check("refuses without the confirm flag", !run("cleanup", "--execute").stdout.includes("cleanup complete"));
  const exec = run("cleanup", "--execute", "--confirm=DELETE-TEST-DATA");
  check("execute", exec.stdout.includes("cleanup complete"), exec.stdout.split("\n").filter(Boolean).slice(-2).join(" | "));

  check("temporary docs gone (incl. nested + missing-parent)", !(await adminDb().doc(`${org}/projects/p1`).get()).exists && !(await adminDb().doc(`${org}/projects/p1/notes/n1`).get()).exists && !(await adminDb().doc(`${org}/projects/p1/ghost/g1/deep/d1`).get()).exists);
  check("temporary user gone", await adminAuth().getUser(u.uid).then(() => false, () => true));
  check("temporary object gone", !(await adminBucket().file("orgs/x/temp.txt").exists())[0]);
  check("counter reset to 0", (await counter.get()).get("value") === 0);
  check("system document content restored (test edit reverted)", (await settings.get()).get("touchedByTest") === undefined);
  check("baseline docs preserved (org, roles, settings, admin)", (await adminDb().doc(org).get()).exists && (await adminDb().collection(org + "/roles").get()).size === baselineDocs && (await settings.get()).exists && (await adminAuth().getUserByEmail("admin@watcon.test")).email === "admin@watcon.test");
  check("diff is clean afterwards", /0 docs, 0 users, 0 objects/.test(run("diff").stdout));
  // go-live switch
  await adminDb().doc("system/live").set({ at: new Date().toISOString() });
  const live = run("cleanup", "--execute", "--confirm=DELETE-TEST-DATA");
  check("system/live disables cleanup", live.status !== 0 && /system\/live/.test(live.stderr));
  rmSync(dir, { recursive: true, force: true });
  console.log(failed ? `${failed} FAILED` : "ALL PASSED");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
