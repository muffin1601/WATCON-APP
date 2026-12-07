export type CodeScopeKey = "PROJECT" | "TASK" | "DEPARTMENT" | "EMPLOYEE" | "ITEM" | "BRAND" | "STOCK_TXN" | "PARTY" | "LOCATION";

const FORMATS: Record<CodeScopeKey, { prefix: string; width: number }> = {
  PROJECT: { prefix: "PRJ", width: 4 },
  TASK: { prefix: "TSK", width: 5 },
  DEPARTMENT: { prefix: "DEP", width: 3 },
  EMPLOYEE: { prefix: "EMP", width: 4 },
  ITEM: { prefix: "ITM", width: 4 },
  BRAND: { prefix: "BRD", width: 3 },
  STOCK_TXN: { prefix: "STX", width: 6 },
  PARTY: { prefix: "PTY", width: 4 },
  LOCATION: { prefix: "LOC", width: 3 },
};

/** Pure formatter: formatCode("TASK", 42) → "TSK-00042". Grows past the width instead of truncating. */
export function formatCode(scope: CodeScopeKey, value: number): string {
  if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid code sequence value: ${value}`);
  const { prefix, width } = FORMATS[scope];
  return `${prefix}-${String(value).padStart(width, "0")}`;
}
