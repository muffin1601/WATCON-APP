import "server-only";
import { COL, type CollectionName } from "@/lib/firebase/paths";
import { col } from "@/lib/firebase/store";
import { formatINRCompact } from "@/lib/money";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";
import { scopeFilter } from "@/modules/commercial/core.fs";

/** One figure on a dashboard shortcut card: the headline number, what it counts, and one short detail line. */
export type ShortcutStat = { value: string; caption: string; detail?: string; alert?: boolean };

type Doc = FirebaseFirestore.DocumentData;

/** Stored money is paise (integer); sum and format as compact ₹. */
const rupees = (paise: number) => formatINRCompact((paise / 100).toFixed(2));
const sum = (rows: Doc[], field: string) => rows.reduce((a, r) => a + (typeof r[field] === "number" ? r[field] : 0), 0);
const n = (v: number) => v.toLocaleString("en-IN");

/** Today and the first of this month as YYYY-MM-DD (business dates are stored as strings). */
function dayKeys() {
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: process.env.NEXT_PUBLIC_APP_TIMEZONE || "Asia/Kolkata" }));
  const d = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  return { today: d(now), monthStart: d(new Date(now.getFullYear(), now.getMonth(), 1)) };
}

/**
 * Headline figures for the dashboard shortcut cards, keyed by the card's href.
 * Each figure is loaded only when the user may open that page; project-tied records are limited to the
 * projects the user can see. A failed figure is left out rather than breaking the dashboard.
 */
export async function getShortcutStats(actor: Actor): Promise<Record<string, ShortcutStat>> {
  const orgId = actor.organizationId;
  const visible = await scopeFilter(actor);
  const { today, monthStart } = dayKeys();

  /** Docs of a collection (only the named fields), limited to visible projects. */
  const scoped = async (name: CollectionName, fields: string[], status?: string[]) => {
    let q: FirebaseFirestore.Query = col(orgId, name);
    if (status) q = q.where("status", "in", status);
    const snap = await q.select("projectId", ...fields).get();
    return snap.docs.map((d) => d.data()).filter((r) => visible(r.projectId ?? null));
  };
  const count = async (q: FirebaseFirestore.Query) => (await q.count().get()).data().count;

  const loaders: [string, PermissionKey | null, () => Promise<ShortcutStat>][] = [
    [
      "/projects",
      null,
      async () => {
        const rows = (await col(orgId, COL.projects).select("status", "archivedAt").get()).docs.map((d): Doc => ({ id: d.id, ...d.data() }));
        const live = rows.filter((p) => !p.archivedAt && visible(p.id));
        const c = (s: string) => live.filter((p) => p.status === s).length;
        return { value: n(c("ACTIVE")), caption: "active", detail: `${c("PLANNING")} planning · ${c("ON_HOLD")} on hold` };
      },
    ],
    [
      "/sales-orders",
      "so.view",
      async () => {
        const rows = await scoped(COL.salesOrders, ["status", "total"], ["PENDING_APPROVAL", "APPROVED", "PARTIALLY_FULFILLED"]);
        const open = rows.filter((r) => r.status !== "PENDING_APPROVAL");
        const pending = rows.length - open.length;
        return { value: n(open.length), caption: "open", detail: `${rupees(sum(open, "total"))} value${pending ? ` · ${pending} to approve` : ""}`, alert: pending > 0 };
      },
    ],
    [
      "/running-bills",
      "rabill.view",
      async () => {
        const rows = await scoped(COL.raBills, ["status", "netPayable"], ["DRAFT", "INTERNAL_REVIEW", "SUBMITTED", "CLIENT_CERTIFIED", "INVOICED", "PARTIALLY_PAID", "DISPUTED"]);
        const unpaid = rows.filter((r) => ["CLIENT_CERTIFIED", "INVOICED", "PARTIALLY_PAID"].includes(r.status));
        const inProgress = rows.filter((r) => ["DRAFT", "INTERNAL_REVIEW", "SUBMITTED"].includes(r.status)).length;
        const disputed = rows.filter((r) => r.status === "DISPUTED").length;
        return { value: n(unpaid.length), caption: "awaiting payment", detail: `${inProgress} in progress${disputed ? ` · ${disputed} disputed` : ""}`, alert: disputed > 0 };
      },
    ],
    [
      "/parties?type=client",
      "parties.view",
      async () => ({ value: n(await count(col(orgId, COL.parties).where("isClient", "==", true).where("status", "==", "ACTIVE"))), caption: "active clients" }),
    ],
    [
      "/material-planning",
      "mrp.view",
      async () => {
        const rows = await scoped(COL.requirements, ["status"], ["OPEN"]);
        return { value: n(rows.length), caption: "open requirements" };
      },
    ],
    [
      "/purchase-orders",
      "po.view",
      async () => {
        const rows = await scoped(COL.purchaseOrders, ["status", "total", "expectedDate"], ["PENDING_APPROVAL", "APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"]);
        const open = rows.filter((r) => r.status !== "PENDING_APPROVAL");
        const pending = rows.length - open.length;
        const late = open.filter((r) => typeof r.expectedDate === "string" && r.expectedDate < today).length;
        const bits = [`${rupees(sum(open, "total"))} value`, pending ? `${pending} to approve` : "", late ? `${late} late` : ""].filter(Boolean);
        return { value: n(open.length), caption: "open", detail: bits.join(" · "), alert: late > 0 || pending > 0 };
      },
    ],
    [
      "/supplier-bills",
      "bills.view",
      async () => {
        const rows = await scoped(COL.supplierBills, ["status", "netPayable", "paidAmount", "adjustedAmount", "dueDate"], ["APPROVED", "PARTIALLY_PAID", "PENDING_APPROVAL"]);
        const open = rows.filter((r) => r.status !== "PENDING_APPROVAL");
        const owed = open.reduce((a, r) => a + (r.netPayable ?? 0) - (r.paidAmount ?? 0) - (r.adjustedAmount ?? 0), 0);
        const overdue = open.filter((r) => typeof r.dueDate === "string" && r.dueDate < today).length;
        return { value: rupees(owed), caption: "to pay", detail: `${open.length} unpaid bill${open.length === 1 ? "" : "s"}${overdue ? ` · ${overdue} overdue` : ""}`, alert: overdue > 0 };
      },
    ],
    [
      "/parties?type=supplier",
      "parties.view",
      async () => ({ value: n(await count(col(orgId, COL.parties).where("isSupplier", "==", true).where("status", "==", "ACTIVE"))), caption: "active suppliers" }),
    ],
    [
      "/stock",
      "items.view",
      async () => {
        const snap = await col(orgId, COL.stockBalances).where("onHand", ">", 0).select("itemBrandId").get();
        return { value: n(new Set(snap.docs.map((d) => d.get("itemBrandId"))).size), caption: "items in stock" };
      },
    ],
    ["/items", "items.view", async () => ({ value: n(await count(col(orgId, COL.items).where("status", "==", "ACTIVE"))), caption: "active items" })],
    ["/brands", "items.view", async () => ({ value: n(await count(col(orgId, COL.brands).where("status", "==", "ACTIVE"))), caption: "active brands" })],
    [
      "/site-receipts",
      "grn.view",
      async () => {
        const rows = await scoped(COL.grns, ["status"], ["SUBMITTED", "DRAFT"]);
        const toConfirm = rows.filter((r) => r.status === "SUBMITTED").length;
        return { value: n(toConfirm), caption: "to confirm", detail: `${rows.length - toConfirm} draft`, alert: toConfirm > 0 };
      },
    ],
    [
      "/challans",
      "grn.view",
      async () => {
        const rows = await scoped(COL.challans, ["status"], ["DRAFT", "DISPATCHED", "PARTIALLY_RECEIVED"]);
        const transit = rows.filter((r) => r.status !== "DRAFT").length;
        return { value: n(transit), caption: "in transit", detail: `${rows.length - transit} draft` };
      },
    ],
    [
      "/payments",
      "payments.view",
      async () => {
        const snap = await col(orgId, COL.payments).where("paymentDate", ">=", monthStart).select("projectId", "direction", "status", "amount").get();
        const rows = snap.docs.map((d) => d.data()).filter((r) => r.status === "POSTED" && visible(r.projectId ?? null));
        const inflow = sum(rows.filter((r) => r.direction === "IN"), "amount");
        const outflow = sum(rows.filter((r) => r.direction === "OUT"), "amount");
        return { value: rupees(inflow), caption: "received this month", detail: `${rupees(outflow)} paid out` };
      },
    ],
  ];

  const results = await Promise.all(
    loaders
      .filter(([, perm]) => !perm || can(actor, perm))
      .map(async ([href, , load]) => {
        try {
          return [href, await load()] as const;
        } catch (e) {
          console.error(`[dashboard] shortcut stat ${href} failed`, e);
          return null;
        }
      }),
  );
  return Object.fromEntries(results.filter((r) => r !== null));
}
