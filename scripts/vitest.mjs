#!/usr/bin/env node
/**
 * Runs vitest from the project folder with an UPPER-case Windows drive letter.
 *
 * When the working folder is "c:\…" (lowercase, as VS Code and some terminals open it), vite loads vitest's own
 * modules twice — once as "c:/…" and once as "C:/…" — and every `describe` fails with
 * "Cannot read properties of undefined (reading 'config')". The vitest config is read too late to fix this, so the
 * working folder is corrected here, before vitest starts. On other systems this simply runs vitest.
 *
 * Usage: node scripts/vitest.mjs [vitest args…]   (e.g. `run --project unit`)
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/^[a-z]:/, (d) => d.toUpperCase());
const cli = path.join(root, "node_modules", "vitest", "vitest.mjs");
const res = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { cwd: root, stdio: "inherit", env: process.env });
process.exit(res.status ?? 1);
