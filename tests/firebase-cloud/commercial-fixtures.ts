/**
 * Batch 3 emulator fixtures (demo-watcon only): a small company with two projects, a client, two
 * suppliers and item–brands, plus low-level seeders so each area can be tested on its own.
 * Business flows in the scenario tests go through the real services instead.
 */
import { randomUUID } from "node:crypto";
import type { signIn } from "./fixtures";

type Actor = Awaited<ReturnType<typeof signIn>>["user"];

export async function setupCommercial(sa: Actor) {
  const T = randomUUID().slice(0, 4).toUpperCase();
  const projects = await import("@/modules/projects/service");
  const parties = await import("@/modules/parties/service");
  const inventory = await import("@/modules/inventory/service");
  const p = { siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "PLANNING", memberIds: [] };
  const projectA = await projects.createProject(sa, { ...p, name: `Tower A ${T}` });
  const projectB = await projects.createProject(sa, { ...p, name: `Bridge B ${T}` });
  const client = await parties.createParty(sa, { name: `Acme Builders ${T}`, isClient: true, stateCode: "27", paymentTermsDays: 30 });
  const supplier = await parties.createParty(sa, { name: `Steel Supply ${T}`, isSupplier: true, stateCode: "27" });
  const supplier2 = await parties.createParty(sa, { name: `Cable House ${T}`, isSupplier: true, stateCode: "29" });
  const cable = await inventory.createItem(sa, { name: `Copper cable 2.5mm ${T}`, unit: "Mtr", category: "Electrical" });
  const pipe = await inventory.createItem(sa, { name: `PVC pipe ${T}`, unit: "Nos", category: "Plumbing" });
  const polycab = await inventory.createBrand(sa, { name: `Polycab ${T}` });
  const finolex = await inventory.createBrand(sa, { name: `Finolex ${T}` });
  const cablePolycab = await inventory.linkBrand(sa, { itemId: cable.id, brandId: polycab.id });
  const cableFinolex = await inventory.linkBrand(sa, { itemId: cable.id, brandId: finolex.id });
  const pipeFinolex = await inventory.linkBrand(sa, { itemId: pipe.id, brandId: finolex.id });
  return { projectA, projectB, client, supplier, supplier2, items: { cable, pipe }, brands: { polycab, finolex }, ib: { cablePolycab: cablePolycab.id, cableFinolex: cableFinolex.id, pipeFinolex: pipeFinolex.id } };
}

export type Commercial = Awaited<ReturnType<typeof setupCommercial>>;

/**
 * Writes a CONFIRMED Sales Order straight in the Batch 3 document shape and syncs the project's
 * requirements — for testing planning / procurement / stores without the sales service.
 */
export async function seedConfirmedSo(sa: Actor, opts: { projectId: string; partyId: string; number?: string; lines: { itemBrandId: string; quantity: string; rate?: string }[] }) {
  const { adminDb } = await import("@/lib/firebase/admin");
  const { ref, nowTs } = await import("@/lib/firebase/store");
  const { COL } = await import("@/lib/firebase/paths");
  const { enc } = await import("@/lib/firebase/numbers");
  const { prepareRequirementSync } = await import("@/modules/planning/requirements.fs");
  const { itemBrandsById } = await import("@/modules/commercial/core.fs");
  const orgId = sa.organizationId;
  const names = await itemBrandsById(orgId);
  const id = randomUUID();
  const lines = opts.lines.map((l, i) => ({ id: randomUUID(), lineNo: i + 1, kind: "MATERIAL", itemBrandId: l.itemBrandId, clientPoLineId: null, description: names.get(l.itemBrandId)!.label, hsnSac: null, unit: names.get(l.itemBrandId)!.item.unit, quantity: enc.qty(l.quantity), rate: enc.rate(l.rate ?? "100"), discountPct: 0, gstRate: enc.pct("18"), taxable: 0, taxAmount: 0, total: 0, deliveredQty: 0, returnedQty: 0, invoicedQty: 0 }));
  const now = nowTs();
  const so = { organizationId: orgId, number: opts.number ?? `SO/TEST/${id.slice(0, 4)}`, projectId: opts.projectId, partyId: opts.partyId, clientPoId: null, orderDate: "2026-12-01", deliveryDate: null, deliveryAddress: null, deliverySchedule: null, billingSchedule: null, paymentTerms: null, taxMode: "INTRA", taxable: 0, taxAmount: 0, total: 0, revision: 0, status: "APPROVED", statusNote: null, notes: null, version: 1, createdById: sa.id, submittedById: sa.id, submittedAt: now, approvedById: sa.id, approvedAt: now, createdAt: now, updatedAt: now, lines, milestones: [], materialItemBrandIds: [...new Set(opts.lines.map((l) => l.itemBrandId))] };
  await adminDb().runTransaction(async (tx) => {
    const commit = await prepareRequirementSync(tx, orgId, sa.id, opts.projectId, { soOverrides: new Map([[id, { ...so, id }]]) });
    tx.create(ref(orgId, COL.salesOrders, id), so);
    commit();
  });
  return { id, lines: lines.map((l) => ({ id: l.id, itemBrandId: l.itemBrandId })) };
}

/** Opening stock straight through the stock engine (owner action; tests only). */
export async function seedStock(sa: Actor, opts: { itemBrandId: string; quantity: string; locationId?: string }) {
  const { adminDb } = await import("@/lib/firebase/admin");
  const { StockPosting } = await import("@/modules/inventory/engine.fs");
  const { systemLocationsFs } = await import("@/modules/commercial/core.fs");
  const { startOfToday } = await import("@/modules/tasks/rules");
  const locationId = opts.locationId ?? (await systemLocationsFs(sa.organizationId)).WAREHOUSE;
  const today = startOfToday();
  return adminDb().runTransaction(async (tx) => {
    const stock = new StockPosting(tx, sa.organizationId, sa.id, today);
    stock.move({ itemBrandId: opts.itemBrandId, locationId, type: "OPENING", direction: "IN", quantity: opts.quantity, txnDate: today, reason: "Test opening stock", idempotencyKey: randomUUID(), sourceType: "manual" });
    await stock.prepare();
    return stock.commit()[0]!;
  });
}

/** Stock balance (onHand / reserved / reservedBy) of one item–brand at a location, as decimal strings. */
export async function balanceOf(orgId: string, itemBrandId: string, locationId: string) {
  const { balanceRef } = await import("@/modules/inventory/engine.fs");
  const { dec } = await import("@/lib/firebase/numbers");
  const d = (await balanceRef(orgId, itemBrandId, locationId).get()).data();
  return { onHand: dec.qty(d?.onHand ?? 0), reserved: dec.qty(d?.reserved ?? 0), reservedBy: Object.fromEntries(Object.entries((d?.reservedBy ?? {}) as Record<string, number>).map(([k, v]) => [k, dec.qty(v)])) };
}
