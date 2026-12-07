import "server-only";

/** Letterhead & document settings (Firestore). */
export * from "./branding.shared";
export { getBranding, updateBranding } from "./settings.fs";
export type { Branding } from "./branding.types";
