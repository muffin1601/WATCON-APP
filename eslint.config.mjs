import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Firebase Cloud Functions: separate codebase with its own tsconfig; compiled output.
    "functions/lib/**",
    // Local tooling / scratch folders (some are not readable by ESLint on Windows).
    ".audit-tools/**",
    ".tools/**",
    ".playwright-mcp/**",
    "functions/node_modules/**",
    "playwright-report/**",
    "test-results/**",
  ]),
]);

export default eslintConfig;
