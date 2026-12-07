import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { freshInstall, makeMember, signIn } from "./fixtures";
import { setupCommercial, seedConfirmedSo, seedStock, balanceOf } from "./commercial-fixtures";
import { hasEmulators } from "./helpers";

/**
 * 10 simultaneous, individually signed-in employees against REAL Firestore (isolated organization, tracked data).
 * Races: reservations, POs against one shortage, GRN posting of one PO line, duplicate client receipts (same key and distinct keys),
 * document numbering, dashboard + accounts loading. Asserts the invariants (no negative stock, no over-purchase / over-receipt,
 * no duplicate transaction, exact money) and records response times to .test-data/concurrency-metrics.json.
 */
const N = 10;
const ms = (t0: number) => Math.round(performance.now() - t0);
const pct = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] ?? 0;
const metrics: Record<string, { n: number; ok: number; p50: number; p95: number; max: number; wallMs: number }> = {};

describe.skipIf(!hasEmulators)("10 concurrent employees (real Firebase)", () => {
  it("keeps stock, purchasing, receipts, payments, numbering and totals exact under contention", async () => {
    const { systemLocationsFs } = await import("@/modules/commercial/core.fs");
    const reservations = await import("@/modules/inventory/reservations.fs");
    const po = await import("@/modules/procurement/po");
    const grn = await import("@/modules/stores/grn");
    const docs = await import("@/modules/documents/attachments");
    const payments = await import("@/modules/payables/payments");
    const sales = await import("@/modules/sales/sales-order");
    const projects = await import("@/modules/projects/service");
    const planning = await import("@/modules/planning/service");
    const dash = await import("@/modules/dashboard/service");
    const acc = await import("@/modules/insights/project-accounts");
    const insights = await import("@/modules/insights/accounts");
    const account = await import("@/modules/sales/client-account");
    const { adminDb } = await import("@/lib/firebase/admin");
    const { inventoryIntegrityReport } = await import("@/modules/inventory/integrity");
    const { pngBytes, pdfBytes } = await import("./helpers");

    const install = await freshInstall();
    const orgId = install.orgId;
    const sa = (await signIn("owner", install.admin.password)).user;
    const c = await setupCommercial(sa);
    const WH = (await systemLocationsFs(orgId)).WAREHOUSE;

    // 10 employees, each with their own real sign-in (Firebase Auth password check + session cookie).
    const tSetup = performance.now();
    const members = await Promise.all(Array.from({ length: N }, async () => makeMember(sa, "ADMIN")));
    // Employees see only projects they manage or belong to: all 10 are members of both projects.
    const pin = (name: string) => ({ name, siteAddress: "Plot 7, Pune", description: "Fit-out", priority: "MEDIUM", status: "PLANNING", memberIds: members.map((m) => m.id) });
    await projects.updateProject(sa, c.projectA.id, pin(c.projectA.name));
    await projects.updateProject(sa, c.projectB.id, pin(c.projectB.name));
    const staff = await Promise.all(members.map(async (m) => (await signIn(m.username, m.password)).user));
    const setupMs = ms(tSetup);

    async function race<T>(name: string, work: (u: (typeof staff)[number], i: number) => Promise<T>) {
      const t0 = performance.now();
      const times: number[] = [];
      const res = await Promise.allSettled(staff.map(async (u, i) => { const s = performance.now(); try { return await work(u, i); } finally { times.push(ms(s)); } }));
      metrics[name] = { n: N, ok: res.filter((r) => r.status === "fulfilled").length, p50: pct(times, 50), p95: pct(times, 95), max: Math.max(...times), wallMs: ms(t0) };
      return res;
    }

    // 1 — simultaneous project access: every employee lists projects and opens both projects' planning at once.
    await race("project access (list + MRP)", async (u) => { const list = await projects.listProjects(u, {} as never); await planning.getMrp(u, { projectId: c.projectA.id, view: "all" }); return list; });

    // 2 — concurrent reservations: 10 employees, 3 m each, alternating projects, only 10 m in the warehouse.
    await seedStock(sa, { itemBrandId: c.ib.cablePolycab, quantity: "10" });
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "20" }] });
    await seedConfirmedSo(sa, { projectId: c.projectB.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "20" }] });
    const resv = await race("stock reservation", (u, i) => reservations.reserveStock(u, { projectId: i % 2 ? c.projectA.id : c.projectB.id, itemBrandId: c.ib.cablePolycab, locationId: WH, quantity: "3" }));
    const won = resv.filter((r) => r.status === "fulfilled").length;
    const b = await balanceOf(orgId, c.ib.cablePolycab, WH);
    expect(won, String((resv.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined)?.reason?.message)).toBe(3);
    expect(b.onHand).toBe("10");
    expect(b.reserved).toBe("9");
    expect(Object.values(b.reservedBy).reduce((s, v) => s + Number(v), 0)).toBe(9);

    // 3 — concurrent POs against one shortage (pipe, 10 needed, 3 each): at most 3 can exist; shortage left = 1.
    await seedConfirmedSo(sa, { projectId: c.projectA.id, partyId: c.client.id, lines: [{ itemBrandId: c.ib.pipeFinolex, quantity: "10" }] });
    const poRes = await race("PO vs same shortage", (u) => po.createPo(u, { projectId: c.projectA.id, partyId: c.supplier.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.pipeFinolex, quantity: "3", rate: "100", discountPct: "0", gstRate: "18" }] }));
    const pos = poRes.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    expect(pos).toHaveLength(3);
    const left = (await planning.getMrp(sa, { projectId: c.projectA.id, view: "all" })).rows.find((r) => r.itemBrandId === c.ib.pipeFinolex)!;
    expect(left.toOrder).toBe("1");

    // 4 — concurrent receipts of ONE PO line (20 ordered, 3 each by 10 employees): never more than ordered, one posting per GRN.
    const big = await po.createPo(sa, { projectId: null, purpose: "WAREHOUSE", partyId: c.supplier.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cableFinolex, quantity: "20", rate: "10", discountPct: "0", gstRate: "18" }] });
    await po.poAction(sa, big.id, "finalize", { version: (await po.getPo(sa, big.id)).po.version });
    const bigLine = (await po.getPo(sa, big.id)).po.lines[0]!;
    const grns = await Promise.all(staff.map(async (u) => { const g = await grn.createGrn(u, { clientKey: randomUUID(), poId: big.id, receiptDate: "2026-12-01", lines: [{ poLineId: bigLine.id, receivedQty: "3" }] }); await docs.uploadAttachment(u, { entityType: "grn", entityId: g.id, category: "MATERIAL_PHOTO" as never, fileName: "p.png", bytes: pngBytes(g.id) }); await docs.uploadAttachment(u, { entityType: "grn", entityId: g.id, category: "DELIVERY_CHALLAN" as never, fileName: "c.pdf", bytes: pdfBytes(g.id) }); return g; }));
    const post = await race("GRN submit (same PO line)", async (u, i) => grn.grnAction(u, grns[i]!.id, "submit", { version: (await grn.getGrn(u, grns[i]!.id)).grn.version }));
    const posted = post.filter((r) => r.status === "fulfilled").length;
    expect(posted).toBe(6); // 6 × 3 = 18 ≤ 20; a 7th would make 21
    expect((await balanceOf(orgId, c.ib.cableFinolex, WH)).onHand).toBe("18");

    // 5 — duplicate payment submissions: one SO, same idempotency key ×10 → one receipt; then 10 distinct receipts of ₹100.
    const so = await sales.createSalesOrder(sa, { projectId: c.projectA.id, partyId: c.client.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10", rate: "100", gstRate: "18" }] });
    await sales.salesOrderAction(sa, so.id, "submit", { version: (await sales.getSalesOrder(sa, so.id)).so.version });
    const key = randomUUID();
    const rec = (u: (typeof staff)[number], amount: string, k: string) => payments.createPayment(u, { direction: "IN", partyId: c.client.id, projectId: c.projectA.id, soId: so.id, paymentDate: "2026-12-04", mode: "BANK_TRANSFER", amount, tdsAmount: "0", idempotencyKey: k, allocations: [] });
    const dup = await race("duplicate receipt (same key)", (u) => rec(u, "500", key));
    const dupIds = new Set(dup.flatMap((r) => (r.status === "fulfilled" ? [r.value.id] : [])));
    expect(dupIds.size).toBe(1);
    await race("distinct receipts", (u) => rec(u, "100", randomUUID()));
    const acct = await account.clientAccount(sa, { projectId: c.projectA.id, soId: so.id });
    expect(acct.paymentReceived).toBe("1500.00"); // 500 once + 10 × 100

    // 6 — document numbering under contention: 10 projects created at once get 10 distinct codes.
    const made = await race("create project (numbering)", (u, i) => projects.createProject(u, { name: `Race ${i} ${randomUUID().slice(0, 4)}`, siteAddress: "S", description: "d", priority: "MEDIUM", status: "PLANNING", memberIds: [] }));
    const codes = made.flatMap((r) => (r.status === "fulfilled" ? [r.value.code] : []));
    expect(codes).toHaveLength(N);
    expect(new Set(codes).size).toBe(N);
    const poNumbers = new Set(pos.map((p) => p.number));
    expect(poNumbers.size).toBe(pos.length);

    // 7 — dashboard + accounts loading for all 10 at once.
    await race("dashboard", (u) => dash.getDashboard(u));
    await race("project accounts summary", (u) => insights.projectAccountsSummary(u));
    await race("project accounts dashboard", (u) => acc.projectAccountsDashboard(u, c.projectA.id));

    // Invariants over the whole organization.
    const integ = await inventoryIntegrityReport(orgId);
    expect(integ.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(await acc.accountsReconciliation(orgId)).toEqual({ errors: 0, issues: [] });
    const balances = await adminDb().collection(`orgs/${orgId}/stockBalances`).get();
    expect(balances.docs.filter((d) => Number(d.get("onHand")) < 0 || Number(d.get("reserved")) < 0)).toHaveLength(0);
    const outs = await adminDb().collection(`orgs/${orgId}/stockMovements`).get();
    const keys = outs.docs.map((d) => d.get("idempotencyKey")).filter(Boolean);
    expect(new Set(keys).size).toBe(keys.length);

    mkdirSync(".test-data", { recursive: true });
    writeFileSync(".test-data/concurrency-metrics.json", JSON.stringify({ at: new Date().toISOString(), employees: N, setupMs, races: metrics }, null, 2));
    console.table(metrics);
  }, 600_000);
});
