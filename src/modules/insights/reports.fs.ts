import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { COL, type CollectionName } from "@/lib/firebase/paths";
import { col, toDate } from "@/lib/firebase/store";
import { dec } from "@/lib/firebase/numbers";
import { addMoney, subMoney } from "@/lib/money";
import type { Actor } from "@/lib/permissions/definitions";
import { itemBrandsById, locationsById, partiesById, scopeFilter, requiredScopeFilter } from "@/modules/commercial/core.fs";
import { projectsById } from "@/lib/firebase/masters";
import { getMrp } from "@/modules/planning/service";
import { computeRaSettlement, readSettlementDocs } from "@/modules/sales/ra-settlement.fs";
import { startOfToday } from "@/modules/tasks/rules";
import type { ReportFilters, ReportRow } from "./reports";

/**
 * Firestore runners for the commercial reports. Same columns, permissions, project scoping and CSV as the
 * PostgreSQL definitions (the table / CSV code is shared); only the data access differs.
 */
type D = DocumentData & { id: string };
const LIMIT = 5000;
const m = (v: unknown) => dec.money(v ?? 0);
const q3 = (v: unknown) => String(Math.round(Number(dec.qty(v ?? 0)) * 1000) / 1000);
const ds = (v: unknown) => toDate(v)?.toISOString().slice(0, 10) ?? null;
const daysBetween = (a: Date, b: Date) => Math.floor((a.getTime() - b.getTime()) / 86_400_000);
const bucket = (days: number) => (days <= 0 ? "Not due" : days <= 30 ? "1–30 days" : days <= 60 ? "31–60 days" : days <= 90 ? "61–90 days" : "Over 90 days");
const OPEN_PO = ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"];

async function scoped(actor: Actor, name: CollectionName, f: ReportFilters, dateField?: string, opts: { required?: boolean } = {}): Promise<D[]> {
  const base = f.projectId ? col(actor.organizationId, name).where("projectId", "==", f.projectId) : col(actor.organizationId, name);
  const keep = await (opts.required ? requiredScopeFilter(actor) : scopeFilter(actor));
  return (await base.get()).docs
    .map((s) => ({ ...s.data(), id: s.id }) as D)
    .filter((r) => keep(r.projectId ?? null))
    .filter((r) => {
      if (!dateField || (!f.from && !f.to)) return true;
      const v = ds(r[dateField]);
      return !!v && (!f.from || v >= f.from) && (!f.to || v <= f.to);
    });
}
const byDateDesc = (field: string) => (a: D, b: D) => String(ds(b[field])).localeCompare(String(ds(a[field])));

export const FS_REPORTS: Record<string, (actor: Actor, f: ReportFilters) => Promise<ReportRow[]>> = {
  "po-register": async (actor, f) => {
    const [rows, projects, parties] = await Promise.all([scoped(actor, COL.purchaseOrders, f, "orderDate"), projectsById(actor.organizationId), partiesById(actor.organizationId)]);
    return rows.sort(byDateDesc("orderDate")).slice(0, LIMIT).map((r) => {
      const lines = (r.lines ?? []) as DocumentData[];
      const ordered = lines.reduce((a, l) => a + Number(l.quantity ?? 0), 0);
      const acc = lines.reduce((a, l) => a + Number(l.acceptedQty ?? 0), 0);
      return { _href: `/purchase-orders/${r.id}`, number: r.number, date: ds(r.orderDate), project: projects.get(r.projectId)?.code ?? null, supplier: parties.get(r.partyId)?.name ?? "", status: r.status, expected: ds(r.expectedDate), taxable: m(r.taxable), total: m(r.total), receivedPct: ordered ? Math.round((acc / ordered) * 100) : 0 };
    });
  },
  "pending-deliveries": async (actor, f) => {
    const t = startOfToday();
    const [pos, projects, parties, ibs] = await Promise.all([scoped(actor, COL.purchaseOrders, f), projectsById(actor.organizationId), partiesById(actor.organizationId), itemBrandsById(actor.organizationId)]);
    const out: (ReportRow & { _k: string })[] = [];
    for (const po of pos.filter((p) => OPEN_PO.includes(p.status))) {
      const exp = toDate(po.expectedDate);
      for (const [i, l] of ((po.lines ?? []) as DocumentData[]).entries()) {
        if (!((l.quantity ?? 0) > (l.acceptedQty ?? 0))) continue;
        const ib = ibs.get(l.itemBrandId);
        out.push({ _k: `${exp ? exp.toISOString() : "~"}-${String(i).padStart(4, "0")}`, _href: `/purchase-orders/${po.id}`, po: po.number, project: projects.get(po.projectId)?.code ?? null, supplier: parties.get(po.partyId)?.name ?? "", item: ib?.item.name ?? "", brand: ib?.brand.name ?? "", ordered: q3(l.quantity), accepted: q3(l.acceptedQty), pending: q3((l.quantity ?? 0) - (l.acceptedQty ?? 0)), unit: l.unit, expected: ds(po.expectedDate), overdueDays: exp && exp < t ? daysBetween(t, exp) : 0 });
      }
    }
    return out.sort((a, b) => a._k.localeCompare(b._k)).slice(0, LIMIT).map(({ _k, ...r }) => r);
  },
  "grn-register": async (actor, f) => {
    const [rows, projects, parties, locs, pos, challans] = await Promise.all([scoped(actor, COL.grns, f, "receiptDate"), projectsById(actor.organizationId), partiesById(actor.organizationId), locationsById(actor.organizationId), col(actor.organizationId, COL.purchaseOrders).get(), col(actor.organizationId, COL.challans).get()]);
    const poNo = new Map(pos.docs.map((d) => [d.id, d.get("number") as string]));
    const dcNo = new Map(challans.docs.map((d) => [d.id, d.get("number") as string]));
    const sum = (vals: number[]) => String(Math.round(vals.reduce((a, v) => a + v, 0)) / 1000);
    return rows.sort(byDateDesc("receiptDate")).slice(0, LIMIT).map((r) => {
      const lines = (r.lines ?? []) as DocumentData[];
      return { _href: `/site-receipts/${r.id}`, number: r.number, date: ds(r.receiptDate), project: projects.get(r.projectId)?.code ?? null, location: locs.get(r.locationId)?.name ?? "", supplier: r.partyId ? (parties.get(r.partyId)?.name ?? null) : null, against: (r.poId && poNo.get(r.poId)) || (r.challanId && dcNo.get(r.challanId)) || null, status: r.status, received: sum(lines.map((l) => l.receivedQty ?? 0)), accepted: sum(lines.map((l) => l.acceptedQty ?? 0)), rejected: sum(lines.flatMap((l) => [l.rejectedQty ?? 0, l.damagedQty ?? 0])) };
    });
  },
  "supplier-bills": async (actor, f) => {
    const t = startOfToday();
    const [rows, projects, parties] = await Promise.all([scoped(actor, COL.supplierBills, f, "invoiceDate"), projectsById(actor.organizationId), partiesById(actor.organizationId)]);
    return rows.filter((r) => r.status !== "CANCELLED").sort(byDateDesc("invoiceDate")).slice(0, LIMIT).map((r) => {
      const settled = addMoney(m(r.paidAmount), m(r.adjustedAmount));
      const out = subMoney(m(r.netPayable), settled);
      const due = toDate(r.dueDate);
      const live = ["APPROVED", "PARTIALLY_PAID"].includes(r.status) && Number(out) > 0;
      return { _href: `/supplier-bills/${r.id}`, number: r.number, invoiceNo: r.supplierInvoiceNo, date: ds(r.invoiceDate), due: ds(r.dueDate), project: projects.get(r.projectId)?.code ?? null, supplier: parties.get(r.partyId)?.name ?? "", status: r.status, match: r.matchStatus, total: m(r.total), tds: m(r.tdsAmount), netPayable: m(r.netPayable), paid: settled, outstanding: live ? out : "0.00", ageing: live ? bucket(due ? daysBetween(t, due) : 0) : "—" };
    });
  },
  payments: async (actor, f) => {
    const [rows, projects, parties] = await Promise.all([scoped(actor, COL.payments, f, "paymentDate"), projectsById(actor.organizationId), partiesById(actor.organizationId)]);
    return rows.sort(byDateDesc("paymentDate")).slice(0, LIMIT).map((r) => ({ _href: `/payments/${r.id}`, number: r.number, date: ds(r.paymentDate), direction: r.direction === "OUT" ? "Payment" : "Receipt", party: parties.get(r.partyId)?.name ?? "", project: projects.get(r.projectId)?.code ?? null, mode: String(r.mode ?? "").replace(/_/g, " ").toLowerCase(), reference: r.reference ?? null, amount: m(r.amount), tds: m(r.tdsAmount), allocated: m(r.allocatedAmount), advance: r.status === "POSTED" ? subMoney(addMoney(m(r.amount), m(r.tdsAmount)), m(r.allocatedAmount)) : "0.00", status: r.status }));
  },
  receivables: async (actor, f) => {
    const t = startOfToday();
    const [rows, projects, parties] = await Promise.all([scoped(actor, COL.raBills, f, undefined, { required: true }), projectsById(actor.organizationId), partiesById(actor.organizationId)]);
    const open = rows.filter((r) => ["CLIENT_CERTIFIED", "INVOICED", "PARTIALLY_PAID"].includes(r.status)).sort((a, b) => String(ds(a.billDate)).localeCompare(String(ds(b.billDate)))).slice(0, LIMIT);
    const settlements = new Map<string, ReturnType<typeof computeRaSettlement>>();
    for (const pid of new Set(open.map((r) => r.projectId as string))) settlements.set(pid, computeRaSettlement(await readSettlementDocs(null, actor.organizationId, pid)));
    return open
      .map((r) => {
        const st = settlements.get(r.projectId)?.bills.get(r.id);
        const due = st?.due ?? m(r.netPayable);
        const paid = st?.paid ?? "0.00";
        const out = Number(due) - Number(paid);
        const age = daysBetween(t, toDate(r.billDate) ?? t);
        return { _href: `/running-bills/${r.id}`, number: r.number, date: ds(r.billDate), project: projects.get(r.projectId)?.code ?? "", client: parties.get(r.partyId)?.name ?? "", netReceivable: due, received: paid, outstanding: out.toFixed(2), overdueDays: Math.max(0, age), ageing: bucket(age), _out: out };
      })
      .filter((r) => r._out > 0)
      .map(({ _out, ...r }) => r);
  },
  "stock-by-location": async (actor, f) => {
    const [bals, resv, locs, ibs, projects] = await Promise.all([col(actor.organizationId, COL.stockBalances).get(), col(actor.organizationId, COL.stockReservations).where("status", "==", "ACTIVE").get(), locationsById(actor.organizationId), itemBrandsById(actor.organizationId), projectsById(actor.organizationId)]);
    const keep = await scopeFilter(actor);
    const reserved = new Map<string, number>();
    for (const r of resv.docs) reserved.set(`${r.get("itemBrandId")}:${r.get("locationId")}`, (reserved.get(`${r.get("itemBrandId")}:${r.get("locationId")}`) ?? 0) + Number(r.get("quantity") ?? 0) - Number(r.get("issuedQty") ?? 0));
    return bals.docs
      .map((b) => ({ ...b.data(), id: b.id }) as D)
      .filter((b) => (b.onHand ?? 0) !== 0)
      .map((b) => ({ b, loc: locs.get(b.locationId), ib: ibs.get(b.itemBrandId) }))
      .filter((x) => x.loc && x.ib && (f.projectId ? x.loc.projectId === f.projectId : true) && keep(x.loc.projectId))
      .sort((a, b) => a.loc!.name.localeCompare(b.loc!.name) || a.ib!.item.name.localeCompare(b.ib!.item.name))
      .slice(0, LIMIT)
      .map(({ b, loc, ib }) => {
        const res = reserved.get(`${b.itemBrandId}:${b.locationId}`) ?? 0;
        const onHand = Number(dec.qty(b.onHand));
        return { location: loc!.name, project: loc!.projectId ? (projects.get(loc!.projectId)?.code ?? null) : null, item: ib!.item.name, brand: ib!.brand.name, unit: ib!.item.unit, onHand: q3(b.onHand), reserved: String(Math.round(res * 1000) / 1000), available: String(Math.round((onHand - res) * 1000) / 1000) };
      });
  },
  "mrp-shortages": async (actor, f) => {
    const keep = await scopeFilter(actor);
    const projects = await projectsById(actor.organizationId);
    const ids = (f.projectId ? [f.projectId] : [...projects.keys()]).filter((id) => keep(id));
    const out: ReportRow[] = [];
    for (const id of ids) {
      const plan = await getMrp(actor, { projectId: id, view: "open" });
      for (const r of plan.rows) {
        const required = Number(r.requiredQty);
        const covered = Number(r.siteStock) + Number(r.poPipeline) + Number(r.openPr) + Number(r.consumed);
        const shortage = required - covered;
        if (shortage > 0) out.push({ project: projects.get(id)?.code ?? "", item: r.item.name, brand: r.brand.name, unit: r.item.unit, required: String(Math.round(required * 1000) / 1000), covered: String(Math.round(covered * 1000) / 1000), shortage: String(Math.round(shortage * 1000) / 1000), requiredBy: r.requiredBy ? String(r.requiredBy).slice(0, 10) : null, _href: `/projects/${id}?tab=planning` });
      }
    }
    return out;
  },
};
