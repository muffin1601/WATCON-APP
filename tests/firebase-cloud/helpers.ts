/**
 * REAL-CLOUD variant of tests/firebase/helpers.ts (project watcon-app-8779f). Requires FIREBASE_CLOUD_TEST_CONFIRM.
 * Nothing here deletes data: clearFirestore / clearAuth are intentionally unavailable.
 */
export const hasEmulators = process.env.FIREBASE_CLOUD_TEST_CONFIRM === "watcon-app-8779f";
export async function clearFirestore(): Promise<never> { throw new Error("clearFirestore is disabled against the real project"); }
export async function clearAuth(): Promise<never> { throw new Error("clearAuth is disabled against the real project"); }
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const pngBytes = (extra = "photo") => new Uint8Array([...PNG, ...new TextEncoder().encode(extra)]);
export const pdfBytes = (extra = "challan") => new TextEncoder().encode(`%PDF-1.4
${extra}
%%EOF`);
