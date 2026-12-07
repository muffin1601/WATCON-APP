/**
 * Fresh Firebase (Firestore + Auth) initialization — idempotent, safe to re-run.
 *
 *   Emulator (default, demo-watcon):  npm run firebase:init
 *   Production (only with the owner's approval):
 *     FIREBASE_INIT_CONFIRM=watcon-app-8779f npm run firebase:init -- --production
 *
 * Super Admin credentials come ONLY from the environment (never hardcoded, never printed):
 *   BOOTSTRAP_ADMIN_NAME, BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_USERNAME, BOOTSTRAP_ADMIN_PASSWORD
 *   BOOTSTRAP_ORG_NAME (optional, default "Company")
 * Without them, everything except the Super Admin is initialized.
 * Creates no business records (no projects, parties, items …).
 */
import "dotenv/config";
import { PRODUCTION_PROJECT_ID, serverFirebaseConfig } from "../../src/lib/firebase/config";
import { initializeFirebase } from "../../src/lib/firebase/init";

function mask(email: string): string {
  const [u = "", d = ""] = email.split("@");
  return `${u.slice(0, 2)}***@${d}`;
}

async function main() {
  const production = process.argv.includes("--production");
  const cfg = serverFirebaseConfig();
  if (!cfg.emulators) {
    if (!production) throw new Error("Refusing to initialize a real Firebase project without --production. Start the emulators (npm run firebase:emulators) for local use.");
    if (process.env.FIREBASE_INIT_CONFIRM !== PRODUCTION_PROJECT_ID || cfg.projectId !== PRODUCTION_PROJECT_ID) {
      throw new Error(`Production initialization requires FIREBASE_INIT_CONFIRM=${PRODUCTION_PROJECT_ID} (owner approval).`);
    }
  } else if (!cfg.projectId.startsWith("demo-")) {
    throw new Error("Emulator project must be a demo- project.");
  }

  const name = process.env.BOOTSTRAP_ADMIN_NAME?.trim();
  const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const username = process.env.BOOTSTRAP_ADMIN_USERNAME?.trim().toLowerCase();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD ?? "";
  const admin = name && email && username && password ? { name, email, username, password } : null;

  const r = await initializeFirebase({ orgName: process.env.BOOTSTRAP_ORG_NAME?.trim() || "Company", admin });
  console.log(`Project: ${cfg.projectId}${cfg.emulators ? " (emulator)" : ""}`);
  console.log(`Organization: ${r.orgCreated ? "created" : "already initialized"}`);
  console.log(`Roles created: ${r.rolesCreated.length ? r.rolesCreated.join(", ") : "none (all present; catalogue synced)"}`);
  console.log(`Settings: ${r.settingsCreated ? "created with defaults" : "present (missing keys filled)"}`);
  console.log(`Counters created: ${r.countersCreated}`);
  if (r.superAdmin === "created") console.log(`Super Admin: created for ${mask(email!)} — sign in and keep the password safe.`);
  else if (r.superAdmin === "exists") console.log("Super Admin: already exists — nothing created.");
  else console.log("Super Admin: skipped (BOOTSTRAP_ADMIN_* not set).");
}

main().catch((e) => {
  console.error(`Initialization failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
