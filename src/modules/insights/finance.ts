import "server-only";

/** Project financial position. Pure types / helpers live in `finance-core.ts`; the aggregation is in `accounts.fs.ts`. */
export * from "./finance-core";
export { projectFinancialsFs as projectFinancials } from "./accounts.fs";
