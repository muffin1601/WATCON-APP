import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase/admin";
import { COL } from "@/lib/firebase/paths";
import { col, ref } from "@/lib/firebase/store";
import { requiredScopeFilter, lineBrandIds, reqBrandIds } from "@/modules/commercial/core.fs";
import type { Api, TracedDoc } from "./trace.types";

/**
 * Procurement ↔ Sales Order tracing on Firestore. Lines ordered from planning carry their requirement;
 * a requirement is the project's need for one item–brand, so the Sales Orders behind it are the
 * project's confirmed orders carrying that item–brand. (Requisitions are retired: none exist here.)
 */
export const traceSalesOrders: Api["traceSalesOrders"] = async (actor, opts) => {
  const reqIds = [...new Set(opts.requirementIds?.filter((x): x is string => !!x) ?? [])];
  if (!reqIds.length) return [];
  const orgId = actor.organizationId;
  const snaps = await adminDb().getAll(...reqIds.map((id) => ref(orgId, COL.requirements, id)));
  const wanted = new Map<string, Set<string>>();
  for (const s of snaps) {
    if (!s.exists || !s.get("projectId")) continue;
    const set = wanted.get(s.get("projectId")) ?? new Set<string>();
    for (const b of reqBrandIds(s.data())) set.add(b);
    wanted.set(s.get("projectId"), set);
  }
  const visible = await requiredScopeFilter(actor);
  const out: { id: string; number: string; orderDate: string }[] = [];
  for (const [projectId, ibs] of wanted) {
    if (!visible(projectId)) continue;
    const sos = await col(orgId, COL.salesOrders).where("projectId", "==", projectId).get();
    for (const so of sos.docs) {
      if (!["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"].includes(so.get("status"))) continue;
      if (((so.get("lines") ?? []) as DocumentData[]).some((l) => lineBrandIds(l).some((b) => ibs.has(b)))) out.push({ id: so.id, number: so.get("number"), orderDate: so.get("orderDate") ?? "" });
    }
  }
  return out.sort((a, b) => a.orderDate.localeCompare(b.orderDate)).slice(0, 20).map(({ id, number }) => ({ id, number }));
};

/** RFQs, POs and receipts that buy the project's requirements for these item–brands. */
export const procurementForSalesOrder: Api["procurementForSalesOrder"] = async (organizationId, projectId, itemBrandIds) => {
  if (!itemBrandIds.length) return [];
  const reqs = await col(organizationId, COL.requirements).where("projectId", "==", projectId).get();
  const ids = new Set(reqs.docs.filter((d) => reqBrandIds(d.data()).some((b) => itemBrandIds.includes(b))).map((d) => d.id));
  if (!ids.size) return [];
  const idList = [...ids];
  const out = new Map<string, TracedDoc>();
  const poIds: string[] = [];
  for (let i = 0; i < idList.length; i += 30) {
    const pos = await col(organizationId, COL.purchaseOrders).where("requirementIds", "array-contains-any", idList.slice(i, i + 30)).get();
    for (const p of pos.docs) {
      if (out.has(`p:${p.id}`)) continue;
      out.set(`p:${p.id}`, { type: "Purchase order", id: p.id, number: p.get("number"), status: p.get("status"), href: `/purchase-orders/${p.id}` });
      poIds.push(p.id);
    }
  }
  const rfqs = await col(organizationId, COL.rfqs).where("projectId", "==", projectId).get();
  for (const r of rfqs.docs) if (((r.get("lines") ?? []) as DocumentData[]).some((l) => l.requirementId && ids.has(l.requirementId))) out.set(`r:${r.id}`, { type: "Rate enquiry", id: r.id, number: r.get("number"), status: r.get("status"), href: `/rate-enquiries/${r.id}` });
  for (let i = 0; i < poIds.length; i += 30) {
    const g = await col(organizationId, COL.grns).where("poId", "in", poIds.slice(i, i + 30)).get();
    for (const d of g.docs) out.set(`g:${d.id}`, { type: "Site receipt", id: d.id, number: d.get("number"), status: d.get("status"), href: `/site-receipts/${d.id}` });
  }
  const order = ["Rate enquiry", "Purchase order", "Site receipt"];
  return [...out.values()].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.number.localeCompare(b.number));
};

/** Requisitions are retired; none exist on Firestore. */
export const procurementForRequisition: Api["procurementForRequisition"] = async () => [];

/** Receipts / bills → PO lines → requirements → Sales Orders. */
export const traceSalesOrdersForPoLines: Api["traceSalesOrdersForPoLines"] = async (actor, poLineIds) => {
  const ids = new Set(poLineIds.filter((x): x is string => !!x));
  if (!ids.size) return [];
  const pos = await col(actor.organizationId, COL.purchaseOrders).where("status", "in", ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED", "FULLY_RECEIVED", "CLOSED"]).get();
  const reqIds: string[] = [];
  for (const p of pos.docs) for (const l of (p.get("lines") ?? []) as DocumentData[]) if (ids.has(l.id) && l.requirementId) reqIds.push(l.requirementId);
  return traceSalesOrders(actor, { requirementIds: reqIds });
};
