/**
 * Reset a user's Firebase Auth password (for when email-based reset is unavailable).
 *
 *   $env:GOOGLE_APPLICATION_CREDENTIALS = "<path to service-account JSON>"
 *   $env:FIREBASE_INIT_CONFIRM = "watcon-app-8779f"      # production only
 *   $env:RESET_EMAIL = "superadmin@watcon.net"
 *   $env:RESET_NEW_PASSWORD = "<new password, 12+ chars>"
 *   npm run firebase:reset-password -- --production
 *
 * The password is read only from the environment and is never printed.
 */
import "dotenv/config";
import { PRODUCTION_PROJECT_ID, serverFirebaseConfig } from "../../src/lib/firebase/config";
import { adminAuth } from "../../src/lib/firebase/admin";

async function main() {
  const cfg = serverFirebaseConfig();
  if (!cfg.emulators) {
    if (!process.argv.includes("--production")) throw new Error("Refusing to touch a real Firebase project without --production.");
    if (process.env.FIREBASE_INIT_CONFIRM !== PRODUCTION_PROJECT_ID || cfg.projectId !== PRODUCTION_PROJECT_ID) {
      throw new Error(`Production reset requires FIREBASE_INIT_CONFIRM=${PRODUCTION_PROJECT_ID}.`);
    }
  }
  const email = process.env.RESET_EMAIL?.trim().toLowerCase();
  const password = process.env.RESET_NEW_PASSWORD ?? "";
  if (!email) throw new Error("Set RESET_EMAIL.");
  if (password.length < 12) throw new Error("RESET_NEW_PASSWORD must be at least 12 characters.");

  const auth = adminAuth();
  const user = await auth.getUserByEmail(email);
  await auth.updateUser(user.uid, { password, disabled: false });
  await auth.revokeRefreshTokens(user.uid);
  console.log(`Password reset for ${email.slice(0, 2)}***@${email.split("@")[1]} on ${cfg.projectId}. Existing sessions revoked.`);
}

main().catch((e) => {
  console.error(`Reset failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
