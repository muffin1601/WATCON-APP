/** Emulator-only helpers. Every call targets the "demo-watcon" emulator, never a real project. */
export const EMULATOR_PROJECT = "demo-watcon";
export const hasEmulators = !!(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_STORAGE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function assertDemo() {
  if (!hasEmulators) throw new Error("Emulators not running");
  if (process.env.FIREBASE_EMULATOR_PROJECT_ID !== EMULATOR_PROJECT) throw new Error("Not the demo project");
}

/** Wipes all Firestore emulator data (emulator REST endpoint — impossible against production). */
export async function clearFirestore() {
  assertDemo();
  const res = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${EMULATOR_PROJECT}/databases/(default)/documents`, { method: "DELETE" });
  if (!res.ok) throw new Error(`clearFirestore failed: ${res.status}`);
}

export async function clearAuth() {
  assertDemo();
  const res = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/${EMULATOR_PROJECT}/accounts`, { method: "DELETE" });
  if (!res.ok) throw new Error(`clearAuth failed: ${res.status}`);
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const pngBytes = (extra = "photo") => new Uint8Array([...PNG, ...new TextEncoder().encode(extra)]);
export const pdfBytes = (extra = "challan") => new TextEncoder().encode(`%PDF-1.4\n${extra}\n%%EOF`);
