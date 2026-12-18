import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { ValidationError } from "@/lib/errors";
import { COL } from "@/lib/firebase/paths";
import { col } from "@/lib/firebase/store";
import { requirePermission, parseInput } from "@/modules/commercial/core";
import { CONFIRMED_SO, assertProjectUsableFs, assertProjectVisibleFs, dec, ensureSiteLocationFs, itemBrandsById, lineBrandIds, locationsById, pmConsumed, pmInTransit, pmRef, readPm, reqBrandIds, systemLocationsFs } from "@/modules/commercial/core.fs";
import { balanceRef } from "@/modules/inventory/engine.fs";
import { adminDb } from "@/lib/firebase/admin";
import { startOfToday } from "@/modules/tasks/rules";
import { challanSchema } from "./challan.shared";
import { createAndMaybeDispatch } from "./challan.fs";
import type { Api, SiteIssueRow } from "./site-issue.types";
import { siteIssueSchema } from "./site-issue.shared";

/**
 * "Issue material to site" on Firestore (same contract as site-issue.ts): the project's open
 * Sales-Order requirements with what was already issued, what remains and what the chosen warehouse
 * can give (its stock minus reservations of OTHER projects), then one ISSUE_TO_SITE challan created —
 * and optionally dispatched — in a single transaction (same clientKey → same challan).
 */

/** Confirmed SO material lines of the project, oldest order first. */
async function projectOrderLines(orgId: string, projectId: string) {
  const snap = await col(orgId, COL.salesOrders).where("projectId", "==", projectId).where("status", "in", [...CONFIRMED_SO]).get();
  return snap.docs
    .sort((a, b) => (a.get("createdAt")?.toMillis?.() ?? 0) - (b.get("createdAt")?.toMillis?.() ?? 0))
    .flatMap((so) => ((so.get("lines") ?? []) as DocumentData[]).filter((l) => l.kind === "MATERIAL" && l.itemBrandId).sort((a, b) => a.lineNo - b.lineNo).map((l) => ({ id: l.id as string, itemBrandId: l.itemBrandId as string, brands: lineBrandIds(l), quantity: (l.quantity ?? 0) as number, so: { id: so.id, number: so.get("number") as string } })));
}

export const siteIssueData: Api["siteIssueData"] = async (actor, projectId, fromLocationId) => {
  requirePermission(actor, "stock.transfer");
  const orgId = actor.organizationId;
  const project = await assertProjectVisibleFs(actor, projectId);
  await systemLocationsFs(orgId);
  const locs = await locationsById(orgId);
  const warehouses = [...locs.values()].filter((l) => l.type === "WAREHOUSE" && l.status === "ACTIVE").sort((a, b) => Number(b.isSystem) - Number(a.isSystem) || a.name.localeCompare(b.name)).map((w) => ({ id: w.id, name: w.name, code: w.code }));
  const from = warehouses.find((w) => w.id === fromLocationId) ?? warehouses.find((w) => w.code === "WH-MAIN") ?? warehouses[0] ?? null;
  const site = [...locs.values()].find((l) => l.type === "SITE" && l.projectId === projectId) ?? null;
  const [reqSnap, names, orders] = await Promise.all([col(orgId, COL.requirements).where("projectId", "==", projectId).where("status", "==", "OPEN").get(), itemBrandsById(orgId), projectOrderLines(orgId, projectId)]);
  const reqs = reqSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as DocumentData & { id: string }).sort((a, b) => String(a.requiredBy ?? "9999").localeCompare(String(b.requiredBy ?? "9999")));
  // A requirement covers every brand allowed for its item: one row per brand (each with its own warehouse stock),
  // sharing the item's required / issued / remaining.
  const ibs = [...new Set(reqs.flatMap((r) => reqBrandIds(r)))];
  const refs = ibs.flatMap((ib) => [pmRef(orgId, projectId, ib), ...(site ? [balanceRef(orgId, ib, site.id)] : []), ...(from ? [balanceRef(orgId, ib, from.id)] : [])]);
  const snaps = refs.length ? await adminDb().getAll(...refs) : [];
  const byPath = new Map(snaps.map((s) => [s.ref.path, s.data()]));
  const issuedOf = (ib: string) => {
    const pm = readPm(byPath.get(pmRef(orgId, projectId, ib).path));
    const siteBal = site ? byPath.get(balanceRef(orgId, ib, site.id).path) : undefined;
    return { issued: (siteBal?.onHand ?? 0) + pmInTransit(pm) + pmConsumed(pm), transit: pmInTransit(pm) };
  };
  const rows: SiteIssueRow[] = reqs.flatMap((r) => {
    const brands = reqBrandIds(r).filter((b) => names.has(b));
    const issued = brands.reduce((a, b) => a + issuedOf(b).issued, 0);
    const transit = brands.reduce((a, b) => a + issuedOf(b).transit, 0);
    const remaining = Math.max(0, (r.requiredQty ?? 0) - issued);
    let left = remaining;
    return brands.map((ib) => {
      const whBal = from ? byPath.get(balanceRef(orgId, ib, from.id).path) : undefined;
      const here = whBal?.onHand ?? 0;
      const own = whBal?.reservedBy?.[projectId] ?? 0;
      const others = (whBal?.reserved ?? 0) - own;
      const available = Math.max(0, here - others);
      // Suggest from the brands in stock, in order, until the remaining quantity is covered.
      const suggested = Math.min(left, available);
      left -= suggested;
      const v = names.get(ib);
      return {
        rowKey: `${r.id}|${ib}`,
        requirementId: r.id,
        itemBrandId: ib,
        brandCount: brands.length,
        item: { id: v?.item.id ?? "", code: v?.item.code ?? "", name: v?.item.name ?? "Item", unit: v?.item.unit ?? "", image: v?.item.image ?? null },
        brand: v?.brand.name ?? "",
        salesOrder: r.salesOrder ?? null,
        orders: orders.filter((o) => o.brands.includes(ib)).map((o) => ({ soLineId: o.id, number: o.so.number, quantity: dec.qty(o.quantity) })),
        required: dec.qty(r.requiredQty ?? 0),
        issued: dec.qty(issued),
        inTransit: dec.qty(transit),
        remaining: dec.qty(remaining),
        atWarehouse: dec.qty(here),
        reservedForProject: dec.qty(own),
        available: dec.qty(available),
        suggested: dec.qty(suggested),
      };
    });
  });
  return { project, warehouses, fromLocationId: from?.id ?? null, rows } as unknown as Awaited<ReturnType<Api["siteIssueData"]>>;
};

export const issueMaterialToSite: Api["issueMaterialToSite"] = async (actor, input) => {
  requirePermission(actor, "stock.transfer");
  const data = parseInput(siteIssueSchema, input);
  const orgId = actor.organizationId;
  await assertProjectUsableFs(actor, data.projectId);
  const seen = new Set<string>();
  data.lines.forEach((l, i) => {
    const key = `${l.requirementId ?? "-"}|${l.itemBrandId}`;
    if (seen.has(key)) throw new ValidationError("The same item in the same brand is selected twice. Combine the quantities on one line.", { [`lines.${i}.itemBrandId`]: "Duplicate." });
    seen.add(key);
  });
  const toLocationId = await ensureSiteLocationFs(orgId, data.projectId);
  const candidates = await projectOrderLines(orgId, data.projectId);
  // Sales-order line of each issued line: the chosen one (validated), else the project's only order line for that material.
  const soLineIds = data.lines.map((l, i) => {
    const own = candidates.filter((c) => c.brands.includes(l.itemBrandId));
    if (l.soLineId) {
      if (!own.some((c) => c.id === l.soLineId)) throw new ValidationError("The chosen sales order does not carry this material in this project.", { [`lines.${i}.soLineId`]: "Mismatch." });
      return l.soLineId;
    }
    return own.length === 1 ? own[0]!.id : null;
  });
  const d = parseInput(challanSchema, { type: "ISSUE_TO_SITE", projectId: data.projectId, fromLocationId: data.fromLocationId, toLocationId, dispatchDate: startOfToday().toISOString().slice(0, 10), vehicleNo: data.vehicleNo, driverName: data.driverName, driverPhone: data.driverPhone, remarks: data.remarks, lines: data.lines.map((l) => ({ itemBrandId: l.itemBrandId, quantity: l.quantity })) });
  d.lines.forEach((l, i) => (l.soLineId = soLineIds[i] ?? null));
  return createAndMaybeDispatch(actor, d, { clientKey: data.clientKey, dispatch: data.issueNow }) as unknown as Awaited<ReturnType<Api["issueMaterialToSite"]>>;
};
