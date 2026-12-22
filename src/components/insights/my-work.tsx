import { ArrowRight, Inbox, PackageCheck, Truck } from "lucide-react";
import { SHOW_INBOX } from "@/lib/features";
import Link from "next/link";
import { COL } from "@/lib/firebase/paths";
import { col } from "@/lib/firebase/store";
import { can, type Actor } from "@/lib/permissions/definitions";
import { scopeFilter } from "@/modules/commercial/core.fs";
import { listApprovals, listSoAmendmentRequests } from "@/modules/insights/approvals";
import { startOfToday } from "@/modules/tasks/rules";

/** Open purchase orders past their expected date (project-scoped). */
async function overdueDeliveries(user: Actor): Promise<number> {
  const today = startOfToday().toISOString().slice(0, 10);
  const [snap, visible] = await Promise.all([col(user.organizationId, COL.purchaseOrders).where("status", "in", ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"]).get(), scopeFilter(user)]);
  return snap.docs.filter((d) => visible(d.get("projectId") ?? null) && typeof d.get("expectedDate") === "string" && d.get("expectedDate") < today).length;
}

/** Dashboard card: what is waiting on this user across modules (approvals, receipts, late deliveries). */
export async function MyWork({ user }: { user: Actor }) {
  const showApprovals = SHOW_INBOX && (can(user, "approvals.view") || user.role === "SUPER_ADMIN");
  const [approvals, amendments, overdue] = await Promise.all([
    showApprovals ? listApprovals(user) : Promise.resolve([]),
    showApprovals ? listSoAmendmentRequests(user) : Promise.resolve([]),
    !can(user, "po.view") ? Promise.resolve(0) : overdueDeliveries(user),
  ]);
  const toApprove = approvals.filter((a) => a.mine && a.kind !== "grn").length + amendments.filter((a) => a.mine).length;
  const toVerify = approvals.filter((a) => a.mine && a.kind === "grn").length;
  const tiles = [
    showApprovals && { href: "/approvals", icon: Inbox, label: "Waiting for your approval", value: toApprove, tone: toApprove > 0 },
    showApprovals && can(user, "grn.post") && { href: "/approvals?kind=grn", icon: PackageCheck, label: "Site receipts to confirm", value: toVerify, tone: toVerify > 0 },
    can(user, "po.view") && { href: "/reports?r=pending-deliveries", icon: Truck, label: "Overdue supplier deliveries", value: overdue, tone: overdue > 0 },
  ].filter(Boolean) as { href: string; icon: typeof Inbox; label: string; value: number; tone: boolean }[];
  if (!tiles.length) return null;
  return (
    <section aria-label="My work" className="mb-6 rounded-xl border bg-card">
      <h2 className="border-b px-5 py-3 text-sm font-semibold">My work</h2>
      <div className={`grid gap-px overflow-hidden rounded-b-xl bg-border ${tiles.length === 3 ? "sm:grid-cols-3" : tiles.length === 2 ? "sm:grid-cols-2" : ""}`}>
        {tiles.map((t) => (
          <Link key={t.href} href={t.href} className="flex items-center gap-3 bg-card px-5 py-4 hover:bg-muted/40">
            <t.icon className={t.tone ? "size-5 text-amber-600" : "size-5 text-muted-foreground"} aria-hidden />
            <div className="min-w-0 flex-1">
              <p className={t.tone ? "text-xl font-semibold text-amber-700 tabular-nums dark:text-amber-300" : "text-xl font-semibold tabular-nums"}>{t.value}</p>
              <p className="text-xs text-muted-foreground">{t.label}</p>
            </div>
            <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
          </Link>
        ))}
      </div>
    </section>
  );
}
