import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { adminDb } from "@/lib/firebase/admin";
import { projectsById } from "@/lib/firebase/masters";
import { COL } from "@/lib/firebase/paths";
import { auditTx, claimUnique, col, has, newId, nowTs, ref, releaseUnique, touch } from "@/lib/firebase/store";
import { addMoney, cmpQty, fmtQty, qtyTimesRate } from "@/lib/money";
import { parseInput, requirePermission } from "@/modules/commercial/core";
import {
  assertProjectUsableFs,
  assertProjectVisibleFs,
  dec,
  enc,
  itemBrandsById,
  partiesById,
  pmConsumed,
  pmInTransit,
  pmReceivedAtSite,
  pmRef,
  pmReturned,
  readPm,
  scopeFilter,
  type ItemBrandView,
  reqBrandIds,
} from "@/modules/commercial/core.fs";
import { balancesFor } from "@/modules/inventory/reservations.fs";
import { startOfToday } from "@/modules/tasks/rules";
import { computeGeneral, computeMrp } from "./mrp";
import { allocatedOf, prepareRequirementSync } from "./requirements.fs";
import type { Api, MrpRow, PlanOrderRow } from "./service.types";
import { generalQtySchema, mrpQuerySchema, planningAttrSchema, requirementSchema } from "./service.shared";

/**
 * Material planning on Firestore. Same figures as service.ts, computed from documents:
 *   balances      stockBalances (onHand, reserved, reservedBy per location; site = project's SITE location)
 *   flows         projectMaterial (site receipts / consumption / transit / returns / damaged)
 *   orders        purchase orders not cancelled (lines attributed via requirementId → requirement.projectId,
 *                 else the PO's project; general stock when neither)
 *   enquiries     open rate enquiries: line quantity − quantity already ordered from it (`orderedQty`)
 * Reads are plain (fresh) reads; the ordering guard re-runs this inside the PO / RFQ transaction after
 * the requirement documents are locked, so a retried transaction always sees the competing order.
 */

const Z = BigInt(0);
const u = (v: unknown) => BigInt(typeof v === "number" ? v : 0);
const s = (b: bigint) => fmtQty(b);
const k = (...parts: (string | null)[]) => parts.map((p) => p ?? "-").join(":");
const isoDay = (d: string | null | undefined) => (d ? `${d}T00:00:00.000Z` : null);

export const PO_LIVE = ["DRAFT", "PENDING_APPROVAL", "REJECTED", "APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"] as const;
const PO_PIPELINE = ["DRAFT", "PENDING_APPROVAL", "REJECTED"];
const PO_APPROVED = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"];
export const RFQ_OPEN = ["DRAFT", "SENT", "RESPONSES_IN", "AWARD_PENDING", "AWARDED"] as const;

type Req = DocumentData & { id: string };

export type PlanOpts = { projectId?: string | null; q?: string; view: "open" | "all"; scope: "project" | "general" | "all"; visible: (projectId: string | null | undefined) => boolean };

/** The plan rows (no permission checks — callers do them). */
export async function computePlan(orgId: string, o: PlanOpts): Promise<MrpRow[]> {
  const wantProject = o.scope !== "general" || !!o.projectId;
  const wantGeneral = o.scope !== "project" && !o.projectId;
  const [names, projects] = await Promise.all([itemBrandsById(orgId), projectsById(orgId)]);
  const match = (ib: ItemBrandView | undefined, projectCode?: string | null) => !o.q || (!!ib && (has(ib.item.name, o.q) || has(ib.item.code, o.q) || has(ib.brand.name, o.q))) || (!!projectCode && has(projectCode, o.q));

  let reqs: Req[] = [];
  if (wantProject) {
    const snap = o.projectId ? await col(orgId, COL.requirements).where("projectId", "==", o.projectId).get() : o.view === "open" ? await col(orgId, COL.requirements).where("status", "==", "OPEN").get() : await col(orgId, COL.requirements).get();
    reqs = snap.docs
      .map((d) => ({ ...d.data(), id: d.id }) as Req)
      .filter((r) => r.projectId && o.visible(r.projectId) && (o.view === "all" || r.status === "OPEN") && names.has(r.itemBrandId) && reqBrandIds(r).some((b) => match(names.get(b), projects.get(r.projectId)?.code)));
    reqs.sort((a, b) => (a.requiredBy ?? "9999").localeCompare(b.requiredBy ?? "9999") || (a.createdAt?.toMillis?.() ?? 0) - (b.createdAt?.toMillis?.() ?? 0));
  }
  const general = new Map<string, { ib: ItemBrandView; req: Req | null }>();
  if (wantGeneral) {
    for (const ib of names.values()) if ((ib.reorderLevel !== null || ib.targetStock !== null) && ib.item.status === "ACTIVE" && ib.brand.status === "ACTIVE" && match(ib)) general.set(ib.id, { ib, req: null });
    const g = await col(orgId, COL.requirements).where("projectId", "==", null).where("status", "==", "OPEN").get();
    for (const d of g.docs) {
      const ib = names.get(d.get("itemBrandId"));
      if (ib && match(ib)) general.set(ib.id, { ib, req: { ...d.data(), id: d.id } });
    }
  }
  if (!reqs.length && !general.size) return [];

  const ibIds = [...new Set([...reqs.flatMap((r) => reqBrandIds(r).filter((b) => names.has(b))), ...general.keys()])];
  const ibSet = new Set(ibIds);
  const [balances, poSnap, rfqSnap, parties] = await Promise.all([
    balancesFor(null, orgId, ibIds),
    col(orgId, COL.purchaseOrders).where("status", "in", [...PO_LIVE]).get(),
    col(orgId, COL.rfqs).where("status", "in", [...RFQ_OPEN]).get(),
    partiesById(orgId),
  ]);
  // Requirement projects for every order / enquiry line we attribute.
  const reqProject = new Map<string, string | null>(reqs.map((r) => [r.id, r.projectId ?? null]));
  for (const v of general.values()) if (v.req) reqProject.set(v.req.id, null);
  const missing = new Set<string>();
  for (const po of poSnap.docs) for (const l of (po.get("lines") ?? []) as DocumentData[]) if (l.requirementId && ibSet.has(l.itemBrandId) && !reqProject.has(l.requirementId)) missing.add(l.requirementId);
  for (const r of rfqSnap.docs) for (const l of (r.get("lines") ?? []) as DocumentData[]) if (l.requirementId && !reqProject.has(l.requirementId)) missing.add(l.requirementId);
  if (missing.size) {
    const snaps = await adminDb().getAll(...[...missing].map((id) => ref(orgId, COL.requirements, id)));
    for (const sn of snaps) if (sn.exists) reqProject.set(sn.id, sn.get("projectId") ?? null);
  }
  // Project material per (project, brand) for every brand of every requirement.
  const pmKeys = [...new Set(reqs.flatMap((r) => reqBrandIds(r).filter((b) => names.has(b)).map((b) => k(b, r.projectId))))];
  const pmDocs = pmKeys.length ? await adminDb().getAll(...pmKeys.map((key) => { const [b, p] = key.split(":"); return pmRef(orgId, p!, b!); })) : [];
  const pmOf = new Map(pmKeys.map((key, i) => [key, readPm(pmDocs[i]!.data())]));

  const add = (m: Map<string, bigint>, key: string, v: bigint) => m.set(key, (m.get(key) ?? Z) + v);
  const g = (m: Map<string, bigint>, key: string) => m.get(key) ?? Z;
  const usable = new Map<string, bigint>();
  const warehouse = new Map<string, bigint>();
  const physical = new Map<string, bigint>();
  const site = new Map<string, bigint>();
  const resAll = new Map<string, bigint>();
  const resWarehouse = new Map<string, bigint>();
  const resProj = new Map<string, bigint>();
  for (const b of balances) {
    const v = u(b.onHand);
    add(physical, b.itemBrandId, v);
    if (b.locationType === "WAREHOUSE" || b.locationType === "SITE") add(usable, b.itemBrandId, v);
    if (b.locationType === "WAREHOUSE") add(warehouse, b.itemBrandId, v);
    if (b.locationType === "SITE" && b.locationProjectId) add(site, k(b.itemBrandId, b.locationProjectId), v);
    add(resAll, b.itemBrandId, u(b.reserved));
    if (b.locationType === "WAREHOUSE") add(resWarehouse, b.itemBrandId, u(b.reserved));
    for (const [p, q] of Object.entries((b.reservedBy ?? {}) as Record<string, number>)) add(resProj, k(b.itemBrandId, p), u(q));
  }

  const incoming = new Map<string, { qty: bigint; expected: string | null }>();
  const pipeline = new Map<string, bigint>();
  const last = new Map<string, { rate: number; partyId: string; at: string }>();
  for (const po of poSnap.docs) {
    const d = po.data();
    for (const l of (d.lines ?? []) as DocumentData[]) {
      if (!ibSet.has(l.itemBrandId)) continue;
      if (!["DRAFT", "REJECTED"].includes(d.status)) {
        const prev = last.get(l.itemBrandId);
        const at = `${d.orderDate}|${d.createdAt?.toMillis?.() ?? 0}`;
        if (!prev || at > prev.at) last.set(l.itemBrandId, { rate: l.rate, partyId: d.partyId, at });
      }
      const project = l.requirementId && reqProject.has(l.requirementId) ? reqProject.get(l.requirementId)! : (d.projectId ?? null);
      const key = k(l.itemBrandId, project);
      const open = u(l.quantity) - u(l.acceptedQty);
      const q = open > Z ? open : Z;
      if (PO_APPROVED.includes(d.status)) {
        const prev = incoming.get(key);
        const exp = prev?.expected && d.expectedDate ? (prev.expected < d.expectedDate ? prev.expected : d.expectedDate) : (prev?.expected ?? d.expectedDate ?? null);
        incoming.set(key, { qty: (prev?.qty ?? Z) + q, expected: exp });
      } else if (PO_PIPELINE.includes(d.status)) add(pipeline, key, q);
    }
  }
  const openRfq = new Map<string, bigint>();
  for (const r of rfqSnap.docs) {
    for (const l of (r.get("lines") ?? []) as DocumentData[]) {
      if (!l.requirementId || l.prLineId || !l.itemBrandId || !ibSet.has(l.itemBrandId) || !reqProject.has(l.requirementId)) continue;
      const open = u(l.quantity) - u(l.orderedQty);
      if (open > Z) add(openRfq, k(l.itemBrandId, reqProject.get(l.requirementId)!), open);
    }
  }

  const today = startOfToday();
  const rateOf = (ib: ItemBrandView) => ib.lastPurchaseRate ?? (last.has(ib.id) ? dec.rate(last.get(ib.id)!.rate) : null);
  const supplierOf = (ib: ItemBrandView) => {
    const p = ib.preferredSupplierId ? parties.get(ib.preferredSupplierId) : null;
    if (p) return { id: p.id, name: p.name };
    const l = last.get(ib.id);
    const lp = l ? parties.get(l.partyId) : null;
    return lp ? { id: lp.id, name: lp.name } : null;
  };
  const itemOf = (ib: ItemBrandView) => ({ id: ib.item.id, code: ib.item.code, name: ib.item.name, unit: ib.item.unit, image: ib.item.image });

  const projectRows: MrpRow[] = reqs.map((r) => {
    // Per item: every figure is the sum over the brands allowed for it.
    const brands = reqBrandIds(r).filter((b) => names.has(b));
    const ibv = names.get(brands[0] ?? r.itemBrandId)!;
    const ib = ibv.id;
    const P = r.projectId as string;
    const sum = (f: (b: string) => bigint) => brands.reduce((a, b) => a + f(b), Z);
    const pms = brands.map((b) => pmOf.get(k(b, P)) ?? readPm(undefined));
    const pmSum = (f: (pm: ReturnType<typeof readPm>) => number) => BigInt(pms.reduce((a, pm) => a + f(pm), 0));
    const consumed = pmSum(pmConsumed);
    const receivedAtSite = pmSum(pmReceivedAtSite);
    const returned = pmSum(pmReturned);
    const transit = pmSum(pmInTransit);
    const damaged = pmSum((pm) => pm.grnDamagedRejected ?? 0);
    const sent = pmSum((pm) => pm.challan.sent ?? 0);
    const siteQ = sum((b) => g(site, k(b, P)));
    const resProjQ = sum((b) => g(resProj, k(b, P)));
    const freeStock = sum((b) => g(warehouse, b) - g(resWarehouse, b));
    const reservedOthers = sum((b) => g(resAll, b)) - resProjQ;
    const incQty = sum((b) => incoming.get(k(b, P))?.qty ?? Z);
    const incExpected = brands.map((b) => incoming.get(k(b, P))?.expected ?? null).filter((x): x is string => !!x).sort()[0] ?? null;
    const pipelineQ = sum((b) => g(pipeline, k(b, P)));
    const openRfqQ = sum((b) => g(openRfq, k(b, P)));
    const usableQ = sum((b) => g(usable, b));
    const physicalQ = sum((b) => g(physical, b));
    const priced = brands.map((b) => names.get(b)!).find((x) => rateOf(x)) ?? ibv;
    const rate = rateOf(priced);
    const result = computeMrp({
      required: dec.qty(r.requiredQty),
      siteStock: s(siteQ),
      inTransit: s(transit),
      consumed: s(consumed),
      projectReserved: s(resProjQ),
      incoming: s(incQty),
      poPipeline: s(pipelineQ),
      openPr: "0",
      openRfq: s(openRfqQ),
      freeStock: s(freeStock),
      receivedAtSite: s(receivedAtSite),
      damagedRejected: s(damaged),
      expectedDate: incExpected ? new Date(isoDay(incExpected)!) : null,
      requiredBy: r.requiredBy ? new Date(isoDay(r.requiredBy)!) : null,
      usableCompany: s(usableQ),
      reorderLevel: ibv.reorderLevel,
      today,
    });
    const free = s(freeStock < Z ? Z : freeStock);
    const p = projects.get(P)!;
    const brandList = brands.map((b) => ({ id: names.get(b)!.brand.id, itemBrandId: b, name: names.get(b)!.brand.name }));
    return {
      rowKey: r.id,
      scope: "PROJECT",
      itemBrandIds: brands,
      brands: brandList,
      requirementId: r.id,
      project: { id: p.id, code: p.code, name: p.name },
      salesOrder: r.salesOrder ?? null,
      itemBrandId: ib,
      item: itemOf(ibv),
      brand: { id: ibv.brand.id, name: brandList.map((b) => b.name).join(" / ") },
      requiredQty: dec.qty(r.requiredQty),
      requiredBy: isoDay(r.requiredBy),
      priority: r.priority ?? "MEDIUM",
      reqStatus: r.status,
      notes: r.notes ?? null,
      issuedQty: result.fulfilled,
      availableStock: free,
      reservedStock: s(resProjQ),
      totalPhysical: s(physicalQ),
      usable: s(usableQ),
      reservedForOthers: s(reservedOthers < Z ? Z : reservedOthers),
      projectReserved: s(resProjQ),
      freeStock: free,
      incoming: s(incQty),
      expectedDate: isoDay(incExpected),
      poPipeline: s(pipelineQ),
      openPr: "0",
      openRfq: s(openRfqQ),
      issuedToSite: s(sent),
      inTransit: s(transit),
      receivedAtSite: s(receivedAtSite),
      siteStock: s(siteQ),
      consumed: s(consumed),
      returned: s(returned),
      damagedRejected: s(damaged),
      lastPurchaseRate: rate,
      gstRate: ibv.item.gstRate,
      estimatedCost: rate && cmpQty(result.toOrder, "0") > 0 ? qtyTimesRate(result.toOrder, rate) : null,
      preferredSupplier: supplierOf(priced),
      reorderLevel: ibv.reorderLevel,
      maxOrderQty: result.orderable,
      minStock: null,
      targetStock: null,
      suggestedQty: null,
      manualQty: null,
      manualLeft: null,
      ...result,
    };
  });

  const generalRows: MrpRow[] = [...general.values()].map(({ ib, req }) => {
    const gk = k(ib.id, null);
    const inc = incoming.get(gk);
    const minStock = ib.reorderLevel;
    const targetStock = ib.targetStock;
    const manualQty = req ? dec.qty(req.requiredQty) : "0";
    const res = computeGeneral({
      onHand: s(g(warehouse, ib.id)),
      reserved: s(g(resWarehouse, ib.id)),
      incoming: s(inc?.qty ?? Z),
      pipeline: s(g(pipeline, gk) + g(openRfq, gk)),
      minStock,
      targetStock,
      manualQty,
      manualAllocated: req ? dec.qty(allocatedOf(req)) : "0",
    });
    const rate = rateOf(ib);
    const levels = targetStock ?? minStock ?? "0";
    return {
      rowKey: req?.id ?? `gen:${ib.id}`,
      scope: "GENERAL",
      itemBrandIds: [ib.id],
      brands: [{ id: ib.brand.id, itemBrandId: ib.id, name: ib.brand.name }],
      requirementId: req?.id ?? null,
      project: null,
      salesOrder: null,
      itemBrandId: ib.id,
      item: itemOf(ib),
      brand: { id: ib.brand.id, name: ib.brand.name },
      requiredQty: cmpQty(manualQty, levels) >= 0 ? manualQty : levels,
      requiredBy: isoDay(req?.requiredBy ?? null),
      priority: req?.priority ?? "MEDIUM",
      reqStatus: req?.status ?? "OPEN",
      notes: req?.notes ?? null,
      issuedQty: "0",
      availableStock: res.available,
      reservedStock: s(g(resWarehouse, ib.id)),
      totalPhysical: s(g(physical, ib.id)),
      usable: s(g(usable, ib.id)),
      reservedForOthers: s(g(resAll, ib.id)),
      projectReserved: "0",
      freeStock: res.available,
      incoming: s(inc?.qty ?? Z),
      expectedDate: isoDay(inc?.expected ?? null),
      poPipeline: s(g(pipeline, gk)),
      openPr: "0",
      openRfq: s(g(openRfq, gk)),
      issuedToSite: "0",
      inTransit: "0",
      receivedAtSite: "0",
      siteStock: "0",
      consumed: "0",
      returned: "0",
      damagedRejected: "0",
      lastPurchaseRate: rate,
      gstRate: ib.item.gstRate,
      estimatedCost: rate && cmpQty(res.toOrder, "0") > 0 ? qtyTimesRate(res.toOrder, rate) : null,
      preferredSupplier: supplierOf(ib),
      reorderLevel: minStock,
      maxOrderQty: null,
      minStock,
      targetStock,
      suggestedQty: res.suggested,
      manualQty,
      manualLeft: res.manualLeft,
      fulfilled: "0",
      remainingNeed: res.toOrder,
      shortage: res.toOrder,
      toOrder: res.toOrder,
      orderable: res.toOrder,
      canReserveNow: "0",
      status: res.status,
      flags: res.belowMinimum ? ["BELOW_REORDER"] : [],
      urgency: res.belowMinimum ? "HIGH" : cmpQty(res.toOrder, "0") > 0 ? "MEDIUM" : "LOW",
    };
  });
  generalRows.sort((a, b) => a.item.name.localeCompare(b.item.name) || a.brand.name.localeCompare(b.brand.name));
  return [...projectRows, ...generalRows];
}

function summarize(rows: MrpRow[]) {
  const count = (st: string) => rows.filter((r) => r.status === st).length;
  return {
    total: rows.length,
    general: rows.filter((r) => r.scope === "GENERAL").length,
    belowMinimum: rows.filter((r) => r.scope === "GENERAL" && r.flags.includes("BELOW_REORDER")).length,
    shortage: count("SHORTAGE") + count("LOW_STOCK"),
    toOrderLines: rows.filter((r) => cmpQty(r.toOrder, "0") > 0).length,
    awaiting: count("AWAITING_DELIVERY") + count("PARTIALLY_RECEIVED"),
    delayed: count("DELAYED"),
    alreadyOrdered: count("ALREADY_ORDERED"),
    fulfilled: count("FULLY_RECEIVED"),
    estimatedCost: addMoney(...rows.map((r) => r.estimatedCost ?? "0")),
    unpricedLines: rows.filter((r) => cmpQty(r.toOrder, "0") > 0 && !r.lastPurchaseRate).length,
  };
}

export const getMrp: Api["getMrp"] = async (actor, raw) => {
  requirePermission(actor, "mrp.view");
  const q = mrpQuerySchema.parse(raw ?? {});
  if (q.projectId) await assertProjectVisibleFs(actor, q.projectId);
  const visible = await scopeFilter(actor);
  const all = await computePlan(actor.organizationId, { projectId: q.projectId, q: q.q, view: q.view, scope: q.scope, visible: (p) => !!p && visible(p) });
  const filtered = q.status ? all.filter((r) => (q.status === "TO_ORDER" ? cmpQty(r.toOrder, "0") > 0 : r.status === q.status || (r.flags as string[]).includes(q.status!))) : all;
  return { rows: filtered, summary: summarize(all), query: q };
};

// ─────────────────────────── Requirements ───────────────────────────

const GENERAL = "general_requirement";
const busy = () => new ConflictError("Another open general-stock requirement exists for this item–brand. Edit that one instead.");

function reqRow(id: string, d: DocumentData) {
  return { id, organizationId: d.organizationId, projectId: d.projectId ?? null, itemBrandId: d.itemBrandId, itemId: d.itemId, requiredQty: dec.qty(d.requiredQty), requiredBy: d.requiredBy ? new Date(isoDay(d.requiredBy)!) : null, priority: d.priority, notes: d.notes ?? null, status: d.status, version: d.version ?? 1, createdById: d.createdById, salesOrderLineId: d.salesOrderLineId ?? null };
}

export const saveRequirement: Api["saveRequirement"] = async (actor, input) => {
  requirePermission(actor, "mrp.manage");
  const data = parseInput(requirementSchema, input);
  if (data.projectId) throw new ValidationError("A project's material requirements come from its Sales Order and cannot be added or changed by hand. To change them, amend the Sales Order. Extra stock is bought for the warehouse on a separate PO.", { projectId: "Driven by the Sales Order." });
  const orgId = actor.organizationId;
  const ib = (await itemBrandsById(orgId)).get(data.itemBrandId);
  if (!ib) throw new NotFoundError("Item–brand");
  return (await adminDb().runTransaction(async (tx) => {
    const found = await tx.get(col(orgId, COL.requirements).where("projectId", "==", null).where("itemBrandId", "==", data.itemBrandId).where("status", "==", "OPEN").limit(1));
    const existing = found.docs[0];
    const id = existing?.id ?? newId();
    const claim = existing ? null : await claimUnique(tx, orgId, GENERAL, data.itemBrandId, id, busy);
    const used = existing ? allocatedOf(existing.data()) : 0;
    if (enc.qty(data.requiredQty) < used) throw new ValidationError(`${dec.qty(used)} ${ib.item.unit} is already on enquiries or orders for this requirement, so it cannot be set lower.`, { requiredQty: `Minimum ${dec.qty(used)}.` });
    const now = nowTs();
    const fields = { requiredQty: enc.qty(data.requiredQty), requiredBy: data.requiredBy, priority: data.priority, notes: data.notes, status: "OPEN", updatedAt: now };
    let doc: DocumentData;
    if (existing) {
      doc = { ...existing.data(), ...fields, version: (existing.get("version") ?? 1) + 1 };
      tx.update(existing.ref, { ...fields, version: doc.version });
    } else {
      claim!();
      doc = { organizationId: orgId, projectId: null, itemBrandId: ib.id, itemId: ib.itemId, ...fields, version: 1, salesOrderLineId: null, salesOrder: null, allocations: {}, createdById: actor.id, createdAt: now };
      tx.create(ref(orgId, COL.requirements, id), doc);
    }
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: existing ? "requirement.updated" : "requirement.created", entityType: "material_requirement", entityId: id, projectId: null, summary: `${existing ? "Updated" : "Added"} requirement ${data.requiredQty} ${ib.item.unit} ${ib.item.name} (${ib.brand.name}) for general stock${existing ? ` (was ${dec.qty(existing.get("requiredQty"))})` : ""}` });
    return reqRow(id, doc);
  })) as unknown as Awaited<ReturnType<Api["saveRequirement"]>>;
};

export const addRequirementsFromSalesOrder: Api["addRequirementsFromSalesOrder"] = async (actor, projectId) => {
  requirePermission(actor, "mrp.manage");
  await assertProjectUsableFs(actor, projectId);
  const orgId = actor.organizationId;
  const openCount = async () => (await col(orgId, COL.requirements).where("projectId", "==", projectId).where("status", "==", "OPEN").count().get()).data().count;
  const before = await openCount();
  await adminDb().runTransaction(async (tx) => (await prepareRequirementSync(tx, orgId, actor.id, projectId))());
  const after = await openCount();
  return { added: Math.max(after - before, 0), open: after };
};

export const setRequirementStatus: Api["setRequirementStatus"] = async (actor, id, status) => {
  requirePermission(actor, "mrp.manage");
  const orgId = actor.organizationId;
  const snap = await ref(orgId, COL.requirements, id).get();
  if (!snap.exists) throw new NotFoundError("Requirement");
  if (snap.get("projectId")) await assertProjectUsableFs(actor, snap.get("projectId"));
  await adminDb().runTransaction(async (tx) => {
    const r = await tx.get(ref(orgId, COL.requirements, id));
    const d = r.data()!;
    const general = !d.projectId;
    const claim = general && status === "OPEN" && d.status !== "OPEN" ? await claimUnique(tx, orgId, GENERAL, d.itemBrandId, id, busy) : null;
    claim?.();
    if (general && status !== "OPEN" && d.status === "OPEN") releaseUnique(tx, orgId, GENERAL, d.itemBrandId);
    tx.update(r.ref, { status, version: (d.version ?? 1) + 1, updatedAt: nowTs() });
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: `requirement.${status.toLowerCase()}`, entityType: "material_requirement", entityId: id, projectId: d.projectId ?? null, summary: `Requirement marked ${status.toLowerCase()}` });
  });
};

/**
 * Manual general-stock "still to order": stored on the OPEN general requirement as allocated + qty,
 * so what is already on order is never asked again. 0 clears the outstanding manual quantity.
 */
export const setGeneralPurchaseQty: Api["setGeneralPurchaseQty"] = async (actor, input) => {
  requirePermission(actor, "mrp.manage");
  const data = parseInput(generalQtySchema, input);
  const orgId = actor.organizationId;
  const ib = (await itemBrandsById(orgId)).get(data.itemBrandId);
  if (!ib) throw new NotFoundError("Item–brand");
  if (ib.item.status !== "ACTIVE" || ib.brand.status !== "ACTIVE") throw new ValidationError(`${ib.item.name} (${ib.brand.name}) is inactive.`, { itemBrandId: "Inactive." });
  return (await adminDb().runTransaction(async (tx) => {
    const found = await tx.get(col(orgId, COL.requirements).where("projectId", "==", null).where("itemBrandId", "==", ib.id).where("status", "==", "OPEN").limit(1));
    const existing = found.docs[0];
    if (!existing && enc.qty(data.quantity) === 0) return null;
    const id = existing?.id ?? newId();
    const claim = existing ? null : await claimUnique(tx, orgId, GENERAL, ib.id, id, busy);
    const used = existing ? allocatedOf(existing.data()) : 0;
    const required = used + enc.qty(data.quantity);
    const now = nowTs();
    let doc: DocumentData;
    if (existing) {
      doc = { ...existing.data(), requiredQty: required, ...(data.notes !== null ? { notes: data.notes } : {}), version: (existing.get("version") ?? 1) + 1, updatedAt: now };
      tx.update(existing.ref, { requiredQty: required, ...(data.notes !== null ? { notes: data.notes } : {}), version: doc.version, updatedAt: now });
    } else {
      claim!();
      doc = { organizationId: orgId, projectId: null, itemBrandId: ib.id, itemId: ib.itemId, requiredQty: required, requiredBy: null, priority: "MEDIUM", notes: data.notes ?? "General stock", status: "OPEN", version: 1, salesOrderLineId: null, salesOrder: null, allocations: {}, createdById: actor.id, createdAt: now, updatedAt: now };
      tx.create(ref(orgId, COL.requirements, id), doc);
    }
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: existing ? "requirement.updated" : "requirement.created", entityType: "material_requirement", entityId: id, projectId: null, summary: `General stock: ${data.quantity} ${ib.item.unit} ${ib.item.name} (${ib.brand.name}) to order${existing ? ` (requested ${dec.qty(existing.get("requiredQty"))} → ${dec.qty(required)})` : ""}` });
    return reqRow(id, doc);
  })) as unknown as Awaited<ReturnType<Api["setGeneralPurchaseQty"]>>;
};

// ─────────────────────────── Already ordered ───────────────────────────

export const listPlanningOrders: Api["listPlanningOrders"] = async (actor, raw) => {
  requirePermission(actor, "mrp.view");
  const q = mrpQuerySchema.parse(raw ?? {});
  if (q.projectId) await assertProjectVisibleFs(actor, q.projectId);
  const orgId = actor.organizationId;
  const [visible, projects, names, reqSnap, poSnap, rfqSnap, parties] = await Promise.all([
    scopeFilter(actor),
    projectsById(orgId),
    itemBrandsById(orgId),
    q.projectId ? col(orgId, COL.requirements).where("projectId", "==", q.projectId).get() : col(orgId, COL.requirements).get(),
    col(orgId, COL.purchaseOrders).where("status", "in", [...PO_LIVE]).get(),
    col(orgId, COL.rfqs).where("status", "in", [...RFQ_OPEN, "CLOSED"]).get(),
    partiesById(orgId),
  ]);
  const inScope = (projectId: string | null) => (q.projectId ? projectId === q.projectId : q.scope === "project" ? !!projectId && visible(projectId) : q.scope === "general" ? !projectId : !projectId || visible(projectId));
  const reqs = new Map<string, string | null>();
  for (const d of reqSnap.docs) if (inScope(d.get("projectId") ?? null)) reqs.set(d.id, d.get("projectId") ?? null);
  const proj = (id: string | null) => (id && projects.get(id) ? { id, code: projects.get(id)!.code } : null);
  const itemOk = (ib: ItemBrandView | undefined) => !q.q || (!!ib && (has(ib.item.name, q.q) || has(ib.item.code, q.q)));
  const rows: PlanOrderRow[] = [];
  for (const po of poSnap.docs) {
    const d = po.data();
    for (const l of (d.lines ?? []) as DocumentData[]) {
      if (!l.requirementId || !reqs.has(l.requirementId)) continue;
      const ib = names.get(l.itemBrandId);
      if (!itemOk(ib)) continue;
      rows.push({ key: `po:${l.id}`, docType: "PO", docId: po.id, number: d.number, status: d.status, href: `/purchase-orders/${po.id}`, date: isoDay(d.orderDate)!, supplier: parties.get(d.partyId)?.name ?? d.partyName ?? null, project: proj(reqs.get(l.requirementId)!), item: { name: ib?.item.name ?? "", code: ib?.item.code ?? "", unit: ib?.item.unit ?? "" }, brand: ib?.brand.name ?? null, quantity: dec.qty(l.quantity), progress: dec.qty(l.acceptedQty) });
    }
  }
  for (const r of rfqSnap.docs) {
    const d = r.data();
    for (const l of (d.lines ?? []) as DocumentData[]) {
      if (!l.requirementId || l.prLineId || !reqs.has(l.requirementId)) continue;
      const ib = l.itemBrandId ? names.get(l.itemBrandId) : undefined;
      const item = ib?.item ?? [...names.values()].find((x) => x.itemId === l.itemId)?.item;
      if (q.q && !(item && (has(item.name, q.q) || has(item.code, q.q)))) continue;
      rows.push({ key: `rfq:${l.id}`, docType: "RFQ", docId: r.id, number: d.number, status: d.status, href: `/rate-enquiries/${r.id}`, date: (d.createdAt?.toDate?.() ?? new Date(0)).toISOString(), supplier: null, project: proj(reqs.get(l.requirementId)!), item: { name: item?.name ?? "", code: item?.code ?? "", unit: item?.unit ?? "" }, brand: ib?.brand.name ?? null, quantity: dec.qty(l.quantity), progress: null });
    }
  }
  rows.sort((a, b) => b.date.localeCompare(a.date));
  return { rows: rows.slice(0, 600), query: q };
};

// ─────────────────────────── Item planning attributes ───────────────────────────

export const setPlanningAttributes: Api["setPlanningAttributes"] = async (actor, itemBrandId, input) => {
  requirePermission(actor, "items.manage");
  const data = parseInput(planningAttrSchema, input);
  const orgId = actor.organizationId;
  const ib = (await itemBrandsById(orgId)).get(itemBrandId);
  if (!ib) throw new NotFoundError("Item–brand");
  const target = data.targetStock === undefined ? ib.targetStock : data.targetStock;
  if (target !== null && data.reorderLevel !== null && cmpQty(target, data.reorderLevel) < 0) throw new ValidationError("Target stock cannot be below the minimum stock.", { targetStock: "Below the minimum." });
  if (data.preferredSupplierId) {
    const sup = (await partiesById(orgId)).get(data.preferredSupplierId);
    if (!sup || !sup.isSupplier) throw new ValidationError("Choose a supplier.", { preferredSupplierId: "Not a supplier." });
  }
  await adminDb().runTransaction(async (tx) => {
    const update: Record<string, unknown> = { reorderLevel: data.reorderLevel === null ? null : enc.qty(data.reorderLevel), updatedAt: nowTs() };
    if (data.targetStock !== undefined) update.targetStock = data.targetStock === null ? null : enc.qty(data.targetStock);
    if (data.preferredSupplierId !== undefined) update.preferredSupplierId = data.preferredSupplierId;
    tx.update(ref(orgId, COL.itemBrands, itemBrandId), update);
    touch(tx, orgId, COL.itemBrands);
    auditTx(tx, { organizationId: orgId, actorId: actor.id, action: "item.planning_updated", entityType: "item", entityId: ib.itemId, summary: `Planning for ${ib.item.code} / ${ib.brand.name}: minimum stock ${data.reorderLevel ?? "none"}, target ${target ?? "none"}` });
  });
};

/** Re-exported for the ordering guard: plan rows of one project as the system sees them (no actor scoping). */
export async function projectPlan(orgId: string, projectId: string) {
  return computePlan(orgId, { projectId, view: "all", scope: "project", visible: () => true });
}
