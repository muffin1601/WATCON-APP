import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The Firebase Admin SDK (and the service-account credential it loads) must never reach a
 * browser bundle. Two layers: every server module imports "server-only" (a client import is
 * a build error), and no "use client" module imports them at all.
 */
const SRC = path.resolve(import.meta.dirname, "../../src");
const SERVER_MODULES = [
  "lib/firebase/admin.ts",
  "lib/firebase/attachments.ts",
  // Batch 2
  "lib/firebase/store.ts",
  "lib/firebase/masters.ts",
  "lib/firebase/identity.ts",
  "lib/firebase/rate-limit.ts",
  "lib/firebase/init.ts",
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return n === "generated" ? [] : files(p);
    return /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
}

describe("Firebase Admin SDK stays server-side", () => {
  it("server Firebase modules are marked server-only", () => {
    for (const rel of SERVER_MODULES) {
      expect(readFileSync(path.join(SRC, rel), "utf8"), rel).toMatch(/^import "server-only";/);
    }
  });

  it("every Firestore service implementation (*.fs.ts) is server-only", () => {
    const fsServices = files(SRC).filter((f) => /\.fs\.ts$/.test(f));
    expect(fsServices.length).toBeGreaterThanOrEqual(10);
    for (const f of fsServices) expect(readFileSync(f, "utf8"), f).toMatch(/^import "server-only";/);
  });

  it("the browser Firebase module is client-only and Auth-only", () => {
    const src = readFileSync(path.join(SRC, "lib/firebase/client.ts"), "utf8");
    expect(src).toMatch(/^import "client-only";/);
    expect(src).not.toMatch(/firebase\/(firestore|storage)|firebase-admin/);
  });

  it('no "use client" module imports firebase-admin or the server Firebase modules', () => {
    const offenders = files(SRC).filter((f) => {
      const s = readFileSync(f, "utf8");
      return /^\s*["']use client["']/.test(s) && /from\s+["'](firebase-admin[^"']*|@\/lib\/firebase\/(admin|attachments|store|masters|identity|rate-limit|init)|[^"']*\.fs)["']/.test(s);
    });
    expect(offenders).toEqual([]);
  });

  it("no NEXT_PUBLIC_ variable carries a server credential", () => {
    const offenders = files(SRC).filter((f) => /NEXT_PUBLIC_[A-Z_]*(PRIVATE|SECRET|CLIENT_EMAIL|CREDENTIAL)/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
