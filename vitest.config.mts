import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      // `server-only` throws outside the React Server bundle; tests run services directly.
      "server-only": path.resolve(import.meta.dirname, "tests/stubs/server-only.ts"),
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["tests/unit/**/*.test.ts"], environment: "node" },
      },
      {
        // Firebase Local Emulator Suite only (demo-watcon). Run via `npm run test:firebase`,
        // which starts the emulators and sets FIRESTORE_EMULATOR_HOST etc.
        extends: true,
        test: {
          name: "firebase",
          include: ["tests/firebase/**/*.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 30_000,
          env: { NODE_ENV: "test", FIREBASE_EMULATOR_PROJECT_ID: "demo-watcon" },
        },
      },
      {
        // REAL Firebase project (watcon-app-8779f), opt-in: FIREBASE_CLOUD_TEST_CONFIRM=watcon-app-8779f.
        // Same test files as "firebase", but ./helpers, ./fixtures and ./commercial-fixtures resolve to tests/firebase-cloud/*
        // (no wipe, unique names). Run via `npm run test:cloud-workflows`; every record it creates is tracked by `npm run testdata`.
        extends: true,
        plugins: [
          {
            name: "cloud-fixtures",
            enforce: "pre",
            resolveId(source: string, importer?: string) {
              if (importer && /tests[\\/]firebase[\\/][^\\/]+$/.test(importer) && /^\.\/(helpers|fixtures|commercial-fixtures)$/.test(source)) {
                return path.resolve(import.meta.dirname, "tests/firebase-cloud", source.slice(2) + ".ts");
              }
              return null;
            },
          },
        ],
        test: {
          name: "cloud",
          globalSetup: ["tests/firebase-cloud/global-setup.ts"],
          include: ["tests/firebase-cloud/*.cloud.test.ts", "tests/firebase/{batch3-workflow,batch4-workflow,stock-engine,stores,procurement,sales,billing,payables,tally-records,accounts,documents,batch6-audit,modules}.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 120_000,
          env: { NODE_ENV: "test" },
        },
      },
    ],
  },
});

