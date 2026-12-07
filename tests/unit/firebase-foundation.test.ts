import { describe, expect, it } from "vitest";
import { EMULATOR_PROJECT_ID, serverFirebaseConfig } from "@/lib/firebase/config";
import { dec, decodeNum, enc, encodeNum, storedUnits } from "@/lib/firebase/numbers";
import { attachmentObjectPath, docPath, ids, uniqueKey } from "@/lib/firebase/paths";
import { addMoney } from "@/lib/money";

const EMU = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099", FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9199" };

describe("exact numbers in Firestore", () => {
  it("stores money, qty, rate and pct as scaled integers and round-trips exactly", () => {
    expect(enc.money("1234.5")).toBe(123450);
    expect(dec.money(123450)).toBe("1234.50");
    expect(enc.qty("12.5")).toBe(12500);
    expect(dec.qty(12500)).toBe("12.5");
    expect(enc.rate("99.1234")).toBe(991234);
    expect(dec.rate(991234)).toBe("99.1234");
    expect(enc.pct("18")).toBe(1800);
    expect(dec.pct(1800)).toBe("18");
    expect(enc.money("-0.01")).toBe(-1);
  });

  it("has no floating-point drift: 0.1 + 0.2 is exactly 0.30", () => {
    expect(0.1 + 0.2).not.toBe(0.3); // why floats are never stored
    expect(dec.money(enc.money("0.1") + enc.money("0.2"))).toBe("0.30");
    expect(dec.money(enc.money(addMoney("0.10", "0.20")))).toBe("0.30");
  });

  it("rounds extra decimals half-up like lib/money", () => {
    expect(enc.money("10.005")).toBe(1001);
    expect(enc.qty("1.0005")).toBe(1001);
  });

  it("rejects values that cannot be stored exactly and corrupt stored values", () => {
    expect(() => encodeNum("money", "100000000000000")).toThrow(RangeError); // > 2^53 paise
    expect(() => encodeNum("money", Number.NaN)).toThrow();
    expect(() => encodeNum("money", "12abc")).toThrow();
    expect(() => decodeNum("money", 1.5)).toThrow(TypeError);
    expect(() => decodeNum("qty", "12")).toThrow(TypeError);
    expect(dec.money(undefined)).toBe("0.00");
    expect(storedUnits(42)).toBe(BigInt(42));
  });
});

describe("Firestore paths and ids", () => {
  it("keeps every document under its organization", () => {
    expect(docPath("org1", "purchaseOrders", "po1")).toBe("orgs/org1/purchaseOrders/po1");
    expect(ids.stockBalance("ib1", "loc1")).toBe("ib1__loc1");
    expect(ids.counter("PO", "2026-27")).toBe("PO__2026-27");
    expect(attachmentObjectPath("org1", "grn", "g1", "a1")).toBe("orgs/org1/attachments/grn/g1/a1");
  });

  it("refuses path-like or unsafe id segments", () => {
    expect(() => docPath("org1", "projects", "../x")).toThrow();
    expect(() => docPath("org/1", "projects", "p")).toThrow();
    expect(() => attachmentObjectPath("o", "grn", "a b", "c")).toThrow();
  });

  it("builds case-insensitive, collision-free uniqueness keys", () => {
    expect(uniqueKey("invoiceNo", "2026-27", "wat/101")).toBe(uniqueKey("invoiceNo", "2026-27", "WAT/101"));
    expect(uniqueKey("invoiceNo", "2026-27", "A|B")).not.toBe(uniqueKey("invoiceNo", "2026-27|A", "B"));
    expect(uniqueKey("invoiceNo", "x")).toMatch(/^invoiceNo_[0-9a-f]+$/);
  });
});

describe("server Firebase config safety", () => {
  it("uses the demo project when emulators are configured", () => {
    const c = serverFirebaseConfig({ ...EMU, NODE_ENV: "test" });
    expect(c).toMatchObject({ projectId: EMULATOR_PROJECT_ID, emulators: true, region: "asia-south1" });
  });

  it("never lets tests reach a real project", () => {
    expect(() => serverFirebaseConfig({ NODE_ENV: "test", FIREBASE_PROJECT_ID: "watcon-app-8779f", FIREBASE_STORAGE_BUCKET: "b" })).toThrow(/without the Local Emulator Suite/);
    expect(() => serverFirebaseConfig({ ...EMU, FIREBASE_EMULATOR_PROJECT_ID: "watcon-app-8779f" })).toThrow(/demo-/);
  });

  it("refuses a partial emulator setup (would split traffic to production)", () => {
    expect(() => serverFirebaseConfig({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", FIREBASE_PROJECT_ID: "p", FIREBASE_STORAGE_BUCKET: "b" })).toThrow(/partially/);
  });

  it("requires project id and bucket in production", () => {
    expect(() => serverFirebaseConfig({ NODE_ENV: "production" })).toThrow(/FIREBASE_PROJECT_ID/);
    expect(() => serverFirebaseConfig({ NODE_ENV: "production", FIREBASE_PROJECT_ID: "p" })).toThrow(/FIREBASE_STORAGE_BUCKET/);
    expect(serverFirebaseConfig({ NODE_ENV: "production", FIREBASE_PROJECT_ID: "p", FIREBASE_STORAGE_BUCKET: "b" })).toMatchObject({ emulators: false });
  });
});
