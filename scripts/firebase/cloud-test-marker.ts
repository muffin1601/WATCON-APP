/**
 * Pre-production switch for automated tests against the real project.
 *   npm run cloudtest:marker -- enable      create system/cloudTest {allowed:true}  (tests may create isolated test organizations)
 *   npm run cloudtest:marker -- go-live     delete system/cloudTest, create system/live (tests + cleanup are blocked for good)
 *   npm run cloudtest:marker -- status
 */
import "dotenv/config";
import { adminDb, firebaseConfig } from "../../src/lib/firebase/admin";

(async () => {
  const cfg = firebaseConfig();
  const cmd = process.argv[2] ?? "status";
  const db = adminDb();
  const marker = db.doc("system/cloudTest"), live = db.doc("system/live");
  if (cmd === "enable") {
    if ((await live.get()).exists) throw new Error("system/live exists — refusing to enable test mode.");
    await marker.set({ allowed: true, at: new Date().toISOString() });
  } else if (cmd === "go-live") {
    if (process.env.GO_LIVE_CONFIRM !== cfg.projectId) throw new Error(`set GO_LIVE_CONFIRM=${cfg.projectId} (irreversible by design)`);
    await live.set({ at: new Date().toISOString() });
    await marker.delete();
  } else if (cmd !== "status") throw new Error("unknown command");
  const [m, l] = await Promise.all([marker.get(), live.get()]);
  console.log(`${cfg.projectId}: cloudTest=${m.exists ? "ENABLED" : "off"} live=${l.exists ? "YES (tests blocked)" : "no"}`);
})().catch((e) => { console.error("ERROR:", e instanceof Error ? e.message : e); process.exit(1); });
