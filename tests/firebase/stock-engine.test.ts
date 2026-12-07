import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, signIn } from "./fixtures";
import { balanceOf, seedConfirmedSo, seedStock, setupCommercial, type Commercial } from "./commercial-fixtures";

/**
 * Batch 3 — the Firestore stock engine and reservations (emulator only): one authoritative ledger,
 * balances that never go negative, reservations that cannot be double-promised, idempotent postings
 * and concurrency safety.
 */
describe.skipIf(!hasEmulators)("Firestore stock engine (emulator)", async () => {
  const { adminDb } = await import("@/lib/firebase/admin");
  const { StockPosting, DuplicatePostingError } = await import("@/modules/inventory/engine.fs");
  const { systemLocationsFs, ensureSiteLocationFs } = await import("@/modules/commercial/core.fs");
  const reservations = await import("@/modules/inventory/reservations.fs");
  const { startOfToday } = await import("@/modules/tasks/rules");

  type Actor = Awaited<ReturnType<typeof signIn>>["user"];
  let sa: Actor;
  let orgId: string;
  let c: Commercial;
  let WH: string;
  const today = () => startOfToday();

  const post = (fn: (s: InstanceType<typeof StockPosting>) => void) =>
    adminDb().runTransaction(async (tx) => {
      const s = new StockPosting(tx, orgId, sa.id, today());
      fn(s);
      await s.prepare();
      return s.commit();
    });
  const out = (ib: string, loc: string, qty: string, projectId: string | null = null, key = randomUUID()) => post((s) => s.move({ itemBrandId: ib, locationId: loc, projectId, type: "TRANSFER_OUT", direction: "OUT", quantity: qty, txnDate: today(), idempotencyKey: key }));

  beforeEach(async () => {
    const install = await freshInstall();
    orgId = install.orgId;
    sa = (await signIn("owner", install.admin.password)).user;
    c = await setupCommercial(sa);
    WH = (await systemLocationsFs(orgId)).WAREHOUSE;
  });

  it("posts the ledger and balance together, never below zero, idempotent per key", async () => {
    const m = await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "100.5" });
    expect(m.code).toBe("STX-000001");
    expect(m.balanceAfter).toBe("100.5");
    await expect(out(c.ib.cablePolycab, WH, "200")).rejects.toThrow(/Insufficient stock/);
    const key = randomUUID();
    await out(c.ib.cablePolycab, WH, "0.5", null, key);
    await expect(out(c.ib.cablePolycab, WH, "0.5", null, key)).rejects.toBeInstanceOf(DuplicatePostingError);
    expect((await balanceOf(orgId, c.ib.cablePolycab, WH)).onHand).toBe("100");
    const ib = (await adminDb().doc(`orgs/${orgId}/itemBrands/${c.ib.cablePolycab}`).get()).data()!;
    expect(ib.currentQty).toBe(100000);
    const moves = await adminDb().collection(`orgs/${orgId}/stockMovements`).get();
    expect(moves.size).toBe(2);
  });

  it("concurrent issues of the same stock: exactly the available quantity leaves, never negative", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "10" });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => out(c.ib.cablePolycab, WH, "3")));
    const ok = results.filter((r) => r.status === "fulfilled").length;
    expect(ok).toBe(3);
    expect((await balanceOf(orgId, c.ib.cablePolycab, WH)).onHand).toBe("1");
    const moves = await adminDb().collection(`orgs/${orgId}/stockMovements`).where("direction", "==", "OUT").get();
    expect(moves.size).toBe(3);
    // Ledger sums to the balance (one authoritative ledger).
    const all = await adminDb().collection(`orgs/${orgId}/stockMovements`).get();
    const sum = all.docs.reduce((a, d) => a + (d.get("direction") === "IN" ? d.get("quantity") : -d.get("quantity")), 0);
    expect(sum).toBe(1000);
  });

  it("reservations: Sales-Order bound, no double promise under concurrency, other project's stock protected", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "10" });
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "8" }] });
    await seedConfirmedSo(sa, { projectId: c.projectB.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "8" }] });
    // Not on the project's SO → refused.
    await expect(reservations.reserveStock(sa, { projectId: c.projectA.id, itemBrandId: c.ib.pipeFinolex, locationId: WH, quantity: "1" })).rejects.toThrow(/not on a confirmed Sales Order/);
    // More than the SO needs → refused.
    await expect(reservations.reserveStock(sa, { projectId: c.projectA.id, itemBrandId: c.ib.cablePolycab, locationId: WH, quantity: "9" })).rejects.toThrow(/at most 8/);
    // Two projects race for the same 10 units (6 each): only one can win.
    const race = await Promise.allSettled([
      reservations.reserveStock(sa, { projectId: c.projectA.id, itemBrandId: c.ib.cablePolycab, locationId: WH, quantity: "6" }),
      reservations.reserveStock(sa, { projectId: c.projectB.id, itemBrandId: c.ib.cablePolycab, locationId: WH, quantity: "6" }),
    ]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const winner = race[0]!.status === "fulfilled" ? c.projectA.id : c.projectB.id;
    const loser = winner === c.projectA.id ? c.projectB.id : c.projectA.id;
    const b = await balanceOf(orgId, c.ib.cablePolycab, WH);
    expect(b.reserved).toBe("6");
    expect(b.reservedBy[winner]).toBe("6");
    // The other project can only take the 4 free units — not the reserved ones.
    await expect(out(c.ib.cablePolycab, WH, "5", loser)).rejects.toThrow(/reserved for other projects/);
    await out(c.ib.cablePolycab, WH, "4", loser);
    // The winner's issue consumes its own reservation.
    await out(c.ib.cablePolycab, WH, "2", winner);
    const after = await balanceOf(orgId, c.ib.cablePolycab, WH);
    expect(after).toMatchObject({ onHand: "4", reserved: "4" });
    const list = await reservations.listReservations(sa, { projectId: winner });
    expect(list[0]).toMatchObject({ quantity: "6", issuedQty: "2", open: "4" });
    // Breakdown for the loser shows the winner's reservation and no free stock.
    const bd = await reservations.stockBreakdown(sa, { itemBrandId: c.ib.cablePolycab, projectId: loser });
    expect(bd).toMatchObject({ warehouseOnHand: "4", free: "0", reservedForOthersTotal: "4" });
    // Release (authorised reassignment) frees it.
    await reservations.releaseReservation(sa, list[0]!.id);
    await expect(reservations.releaseReservation(sa, list[0]!.id)).rejects.toThrow(/no longer active/);
    // Released → the project's entry disappears from reservedBy (no stale "reserved for others").
    expect(await balanceOf(orgId, c.ib.cablePolycab, WH)).toMatchObject({ reserved: "0", reservedBy: {} });
  });

  it("automatic reservation reserves only free warehouse stock up to the open need", async () => {
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "5" });
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "8" }] });
    const queued = await adminDb().runTransaction(async (tx) => {
      const s = new StockPosting(tx, orgId, sa.id, today());
      const q = await reservations.queueAutoReservations(tx, s, orgId, c.projectA.id);
      await s.prepare();
      s.commit();
      return q;
    });
    expect(queued).toEqual([{ itemBrandId: c.ib.cablePolycab, locationId: WH, quantity: "5" }]);
    // Running it again reserves nothing more (no duplicate reservation).
    const again = await adminDb().runTransaction(async (tx) => {
      const s = new StockPosting(tx, orgId, sa.id, today());
      const q = await reservations.queueAutoReservations(tx, s, orgId, c.projectA.id);
      await s.prepare();
      s.commit();
      return q;
    });
    expect(again).toEqual([]);
    expect((await balanceOf(orgId, c.ib.cablePolycab, WH)).reservedBy[c.projectA.id]).toBe("5");
  });

  it("site flows feed the project-material read model; reversal posts once", async () => {
    const site = await ensureSiteLocationFs(orgId, c.projectA.id);
    const m = await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "7", locationId: site });
    const pm = (await adminDb().doc(`orgs/${orgId}/projectMaterial/${c.projectA.id}__${c.ib.cablePolycab}`).get()).data()!;
    expect(pm.site.OPENING).toBe(7000);
    const { reversalMove } = await import("@/modules/inventory/engine.fs");
    const orig = (await adminDb().doc(`orgs/${orgId}/stockMovements/${m.id}`).get()).data()!;
    await post((s) => s.move(reversalMove({ id: m.id, data: orig }, "Entered twice", today())));
    await expect(post((s) => s.move(reversalMove({ id: m.id, data: orig }, "Again", today())))).rejects.toBeInstanceOf(DuplicatePostingError);
    const pm2 = (await adminDb().doc(`orgs/${orgId}/projectMaterial/${c.projectA.id}__${c.ib.cablePolycab}`).get()).data()!;
    expect(pm2.site.OPENING).toBe(0);
    expect((await balanceOf(orgId, c.ib.cablePolycab, site)).onHand).toBe("0");
  });
});
