/**
 * READ-ONLY connectivity check against the real Firebase project. Writes nothing.
 *
 *   npm run firebase:check
 *
 * Prints booleans / counts only — never keys, tokens or user data. Checks:
 *   config consistency · Admin credential · Firestore (list root collections) ·
 *   Storage (bucket metadata: location, public access prevention) · Auth (can list 1 user) ·
 *   Web API key accepted by Identity Toolkit (public config endpoint).
 */
import "dotenv/config";
import { config as loadEnv } from "dotenv";
import { PRODUCTION_PROJECT_ID, publicFirebaseConfig } from "../../src/lib/firebase/config";
import { adminAuth, adminBucket, adminDb, firebaseConfig } from "../../src/lib/firebase/admin";

loadEnv({ path: ".env.local", override: true, quiet: true });

type Row = { check: string; ok: boolean; detail?: string };
const rows: Row[] = [];
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0].slice(0, 160) : "error");

async function step(check: string, fn: () => Promise<string | undefined>) {
  try {
    rows.push({ check, ok: true, detail: await fn() });
  } catch (e) {
    rows.push({ check, ok: false, detail: msg(e) });
  }
}

async function main() {
  const cfg = firebaseConfig();
  if (cfg.emulators) throw new Error("Emulator variables are set — this check is for the real project only.");
  rows.push({ check: "server project id", ok: cfg.projectId === PRODUCTION_PROJECT_ID, detail: cfg.projectId });
  rows.push({ check: "region", ok: cfg.region === "asia-south1", detail: cfg.region });
  await step("web config complete", async () => {
    const pub = publicFirebaseConfig();
    if (pub.projectId !== cfg.projectId) throw new Error("NEXT_PUBLIC project id differs from server project id");
    if (pub.storageBucket !== cfg.storageBucket) throw new Error("NEXT_PUBLIC bucket differs from server bucket");
    return "matches server";
  });
  await step("Firestore read (root collections)", async () => {
    const cols = await adminDb().listCollections();
    return `${cols.length} root collection(s)`;
  });
  await step("Storage bucket metadata", async () => {
    const [m] = await adminBucket().getMetadata();
    const pap = m.iamConfiguration?.publicAccessPrevention ?? "unknown";
    const ubla = m.iamConfiguration?.uniformBucketLevelAccess?.enabled ?? false;
    return `location=${m.location} publicAccessPrevention=${pap} uniformAccess=${ubla}`;
  });
  await step("Auth admin (list 1 user)", async () => {
    const r = await adminAuth().listUsers(1);
    return `${r.users.length ? "≥1 user exists" : "no users yet"}`;
  });
  await step("Web API key accepted", async () => {
    const pub = publicFirebaseConfig();
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects?key=${encodeURIComponent(pub.apiKey)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // This endpoint reports the project NUMBER, which is also the messaging sender id.
    const body = (await res.json()) as { projectId?: string; authorizedDomains?: string[] };
    if (body.projectId !== pub.messagingSenderId) throw new Error("key belongs to another project");
    return `ok (${body.authorizedDomains?.length ?? 0} authorized domain(s))`;
  });

  for (const r of rows) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.check}${r.detail ? ` — ${r.detail}` : ""}`);
  process.exitCode = rows.every((r) => r.ok) ? 0 : 1;
}

main().catch((e) => {
  console.error(`FAIL  ${msg(e)}`);
  process.exit(1);
});
