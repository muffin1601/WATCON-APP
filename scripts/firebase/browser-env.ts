/**
 * Emulator-only staging environment for manual / scripted BROWSER testing of the production build.
 *
 *   node scripts/firebase/emulators.mjs exec "npx tsx --conditions=react-server scripts/firebase/browser-env.ts"
 *
 * Initializes an empty organisation on the emulators (Super Admin + one Employee per role of interest), starts
 * `next start` (run `next build` first) on BROWSER_PORT (default 3200) and stays alive until killed.
 * Credentials are throwaway EMULATOR credentials and are written to the file in BROWSER_CREDS (never production).
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const PORT = Number(process.env.BROWSER_PORT ?? 3200);
async function main() {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error("Run inside the emulators (emulators.mjs exec).");
  const { initializeFirebase } = await import("../../src/lib/firebase/init");
  const owner = { name: "Owner Admin", email: "owner@watcon.test", username: "owner", password: "OwnerPass-2026-x1" };
  await initializeFirebase({ orgName: "WATCON Staging", admin: owner });
  const auth = await import("../../src/modules/auth/service");
  const { token } = await auth.login({ identifier: "owner", password: owner.password }, { ip: "127.0.0.1" });
  const sa = (await auth.validateSessionToken(token))!;
  const members = await import("../../src/modules/members/service");
  const departments = await import("../../src/modules/departments/service");
  const dept = await departments.createDepartment(sa, { name: "Projects" });
  const mk = (fullName: string, username: string, role: string) => members.createMember(sa, { fullName, email: `${username}@watcon.test`, username, role: role as never, password: "EmpPass-2026-x1", primaryDepartmentId: dept.id, additionalDepartmentIds: [] } as never);
  await mk("Priya Employee", "priya", "ADMIN");
  await mk("Sam Stores", "sam", "STOREKEEPER");
  await mk("Vik Viewer", "vik", "VIEWER");
  const creds = { owner: owner.password, employees: "EmpPass-2026-x1", users: ["priya", "sam", "vik"], port: PORT };
  if (process.env.BROWSER_CREDS) writeFileSync(process.env.BROWSER_CREDS, JSON.stringify(creds));
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(PORT), "-H", "127.0.0.1"], { env: { ...process.env, NODE_ENV: "production", JOB_SECRET: "browser-job-secret-0123456789-abcdefghij" }, stdio: "inherit" });
  process.on("SIGTERM", () => server.kill());
  console.log(`READY http://127.0.0.1:${PORT}`);
  await new Promise(() => {});
}
main().catch((e) => { console.error(e); process.exit(1); });
