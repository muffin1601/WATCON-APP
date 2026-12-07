/**
 * Runs the Firebase Local Emulator Suite on the isolated "demo-watcon" project.
 * A "demo-" project has no cloud resources, so nothing here can reach production.
 *
 *   node scripts/firebase/emulators.mjs start            # Auth, Firestore, Storage + UI (http://127.0.0.1:4000)
 *   node scripts/firebase/emulators.mjs exec "<command>" # start, run <command>, stop (used by npm run test:firebase)
 *
 * The emulators need Java 21+. Uses `java` from PATH, else a portable JRE unpacked under
 * .tools/ (git-ignored), e.g. .tools/jdk-21.0.13.1+2-jre/.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..");
const PROJECT = "demo-watcon";
const ONLY = "auth,firestore,storage";

function javaHome() {
  const probe = spawnSync("java", ["-version"], { stdio: "ignore", shell: process.platform === "win32" });
  if (probe.status === 0) return null; // already on PATH
  const tools = path.join(root, ".tools");
  const jdk = existsSync(tools) ? readdirSync(tools).find((d) => /^(jdk|jre)/i.test(d) && existsSync(path.join(tools, d, "bin"))) : undefined;
  if (!jdk) {
    console.error("Java 21+ is required for the Firebase emulators. Install a JDK, or unpack a portable JRE into .tools/ (see docs/firebase-migration/PROGRESS.md).");
    process.exit(1);
  }
  return path.join(tools, jdk);
}

const [mode = "start", command] = process.argv.slice(2);
const home = javaHome();
const env = { ...process.env };
if (home) {
  env.JAVA_HOME = home;
  env.PATH = `${path.join(home, "bin")}${path.delimiter}${env.PATH ?? env.Path ?? ""}`;
  delete env.Path;
}
// Never let a credential leak into an emulator run.
delete env.GOOGLE_APPLICATION_CREDENTIALS;
delete env.FIREBASE_PRIVATE_KEY;
delete env.FIREBASE_CLIENT_EMAIL;
env.FIREBASE_EMULATOR_PROJECT_ID = PROJECT;

const args =
  mode === "exec"
    ? ["emulators:exec", "--project", PROJECT, "--only", ONLY, command ?? "npx vitest run --project firebase"]
    : ["emulators:start", "--project", PROJECT, "--only", `${ONLY},ui`];

// On Windows `firebase` is a .cmd shim, which needs a shell; quote arguments that contain spaces.
const win = process.platform === "win32";
const finalArgs = win ? args.map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)) : args;
const r = spawnSync("firebase", finalArgs, { cwd: root, env, stdio: "inherit", shell: win });
process.exit(r.status ?? 1);
