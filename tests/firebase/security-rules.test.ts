import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, initializeAuth, inMemoryPersistence, signOut } from "firebase/auth";
import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, getFirestore, setDoc } from "firebase/firestore";
import { connectStorageEmulator, getBytes, getStorage, ref, uploadBytes } from "firebase/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMULATOR_PROJECT, clearAuth, clearFirestore, hasEmulators, pngBytes } from "./helpers";

/**
 * Deny-by-default: a browser (Web SDK), signed in or not, can neither read nor write any
 * Firestore document or Storage object — even ones that exist. Runs against the emulators
 * with the real firebase/firestore.rules and firebase/storage.rules.
 */
describe.skipIf(!hasEmulators)("security rules deny all client access (emulator)", async () => {
  const { adminBucket, adminDb } = await import("@/lib/firebase/admin");
  let app: FirebaseApp;
  const hostPort = (v: string) => {
    const [h, p] = v.split(":");
    return [h, Number(p)] as const;
  };

  beforeAll(async () => {
    await clearFirestore();
    await clearAuth();
    // Seed with the Admin SDK (bypasses rules), so denials are not just "missing document".
    await adminDb().doc("orgs/org-a/projects/p1").set({ name: "Tower A", contractValue: 1500000 });
    await adminDb().doc("orgs/org-a/users/u1").set({ fullName: "Test", role: "ADMIN" });
    await adminBucket().file("orgs/org-a/attachments/grn/g1/a1").save(Buffer.from(pngBytes()), { resumable: false });

    app = initializeApp({ projectId: EMULATOR_PROJECT, apiKey: "demo-api-key", storageBucket: `${EMULATOR_PROJECT}.appspot.com` }, "rules-test");
    const fs = getFirestore(app);
    connectFirestoreEmulator(fs, ...hostPort(process.env.FIRESTORE_EMULATOR_HOST!));
    const st = getStorage(app);
    connectStorageEmulator(st, ...hostPort(process.env.FIREBASE_STORAGE_EMULATOR_HOST!));
    const auth = initializeAuth(app, { persistence: inMemoryPersistence });
    connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
  });

  afterAll(async () => {
    if (app) await deleteApp(app);
    if (hasEmulators) await adminBucket().deleteFiles({ force: true });
  });

  async function expectDenied(p: Promise<unknown>) {
    await expect(p).rejects.toMatchObject({ code: expect.stringMatching(/permission-denied|storage\/unauthorized/) });
  }

  async function assertAllDenied() {
    const fs = getFirestore(app);
    const st = getStorage(app);
    await expectDenied(getDoc(doc(fs, "orgs/org-a/projects/p1")));
    await expectDenied(getDocs(collection(fs, "orgs/org-a/projects")));
    await expectDenied(getDoc(doc(fs, "orgs/org-a/users/u1")));
    await expectDenied(setDoc(doc(fs, "orgs/org-a/projects/p2"), { name: "injected" }));
    await expectDenied(setDoc(doc(fs, "orgs/org-a/projects/p1"), { contractValue: 1 }, { merge: true }));
    await expectDenied(getBytes(ref(st, "orgs/org-a/attachments/grn/g1/a1")));
    await expectDenied(uploadBytes(ref(st, "orgs/org-a/attachments/grn/g1/evil"), pngBytes()));
  }

  it("denies an anonymous (signed-out) browser", async () => {
    await assertAllDenied();
  });

  it("denies a signed-in browser user too", async () => {
    const auth = getAuth(app);
    const cred = await createUserWithEmailAndPassword(auth, "rules-test@example.test", "Str0ng-pass-123");
    expect(cred.user.uid).toBeTruthy();
    await assertAllDenied();
    await signOut(auth);
  });

  it("left the seeded data untouched", async () => {
    expect((await adminDb().doc("orgs/org-a/projects/p1").get()).get("contractValue")).toBe(1500000);
    expect((await adminDb().doc("orgs/org-a/projects/p2").get()).exists).toBe(false);
    const [exists] = await adminBucket().file("orgs/org-a/attachments/grn/g1/evil").exists();
    expect(exists).toBe(false);
  });
});
