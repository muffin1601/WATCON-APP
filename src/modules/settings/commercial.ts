import "server-only";

/** Commercial settings, numbering series, approval limits (Firestore). */
export * from "./commercial.shared";
export { getCommercialAdmin, updateCommercialSettings, updateSeries, setApprovalLimit } from "./settings.fs";
