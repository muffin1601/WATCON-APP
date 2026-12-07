import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";

/**
 * Real-project security checks that the emulator cannot give:
 *  1. Public self-registration is blocked at the project level (blockSelfRegistration function was removed).
 *  2. A Firebase user that WATCON never provisioned (no org claim, no profile, no login map) cannot sign in to WATCON, even with the
 *     correct Firebase password and a valid Firebase session cookie.
 *  3. The browser-restricted web API key is rejected without the allowed Referer and from other origins.
 */
const KEY = process.env.NEXT_PUBLIC_FIREBASE_API_KEY!;
const OK_REFERER = "https://watcon-erp-preview.vercel.app/";
const itk = (m: string, body: unknown, referer: string | null) => fetch(`https://identitytoolkit.googleapis.com/v1/${m}?key=${KEY}`, { method: "POST", headers: { "content-type": "application/json", ...(referer ? { referer } : {}) }, body: JSON.stringify(body) });

describe.skipIf(!hasEmulators)("security (real Firebase)", () => {
  it("blocks public sign-up, refuses unprovisioned Firebase users, restricts the API key", async () => {
    const email = `signup.probe.${randomBytes(4).toString("hex")}@watcon.test`;
    const pw = `Prb${randomBytes(8).toString("base64url")}9a`;

    // 1. Public sign-up through the REST API (what a hostile visitor would do with the public key).
    const signup = await itk("accounts:signUp", { email, password: pw, returnSecureToken: true }, OK_REFERER);
    const sj = (await signup.json()) as { error?: { message?: string } };
    expect(signup.status).toBe(400);
    expect(sj.error?.message).toMatch(/ADMIN_ONLY_OPERATION/);
    const { adminAuth } = await import("@/lib/firebase/admin");
    await expect(adminAuth().getUserByEmail(email)).rejects.toThrow(); // nothing was created

    // 2. Unprovisioned but legitimate-looking Firebase user (e.g. created by someone with Admin SDK access, or left over).
    const user = await adminAuth().createUser({ email: `unprov.${randomBytes(4).toString("hex")}@watcon.test`, password: pw });
    const { login, validateSessionToken } = await import("@/modules/auth/service");
    await expect(login({ identifier: user.email!, password: pw }, { ip: "203.0.113.50", userAgent: "vitest" })).rejects.toThrow();
    await expect(login({ identifier: "no-such-username", password: pw }, { ip: "203.0.113.50", userAgent: "vitest" })).rejects.toThrow();
    // Even with a genuine Firebase ID token → session cookie for that user, WATCON rejects it (no org claim / session record).
    const si = (await (await itk("accounts:signInWithPassword", { email: user.email, password: pw, returnSecureToken: true }, OK_REFERER)).json()) as { idToken: string };
    const cookie = await adminAuth().createSessionCookie(si.idToken, { expiresIn: 3600_000 });
    expect(await validateSessionToken(cookie)).toBeNull();
    expect(await validateSessionToken(`x.${cookie}`)).toBeNull();
    await adminAuth().deleteUser(user.uid);

    // 3. API key restrictions: no Referer, or a foreign origin → blocked.
    for (const ref of [null, "https://evil.example/"]) {
      const r = await itk("accounts:signInWithPassword", { email, password: pw, returnSecureToken: true }, ref);
      expect(r.status, `referer=${ref}`).toBe(403);
    }
  }, 120_000);
});
