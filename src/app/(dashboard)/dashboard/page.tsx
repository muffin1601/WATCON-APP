import {
  BarChart3,
  Boxes,
  Building2,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  FolderKanban,
  HandCoins,
  PackageCheck,
  PackageSearch,
  Plus,
  ScrollText,
  ShoppingCart,
  Tags,
  Truck,
  Wallet,
  Warehouse,
  type LucideIcon,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { MyWork } from "@/components/insights/my-work";
import { QUICK_ACTIONS, type QuickActionKey } from "@/components/layout/quick-actions";
import { StatusBadge } from "@/components/shared/badges";
import { PageHeader } from "@/components/shared/page-header";
import { EmptyState } from "@/components/shared/states";
import { Button } from "@/components/ui/button";
import { requireUser } from "@/lib/auth/session";
import { formatDate } from "@/lib/format";
import { can, type PermissionKey } from "@/lib/permissions/definitions";
import { getDashboard } from "@/modules/dashboard/service";
import { getShortcutStats } from "@/modules/dashboard/shortcut-stats";

export const metadata: Metadata = { title: "Dashboard" };

type QuickLink = { href: string; label: string; icon: LucideIcon; perm?: PermissionKey; hint?: string };

/** Frequently used pages, in sidebar order (sales → purchases → stock → accounts), shown as one grid of cards. Each card shows only when the user may open it. */
const LINK_GROUPS: { title: string; links: QuickLink[] }[] = [
  {
    title: "Sales",
    links: [
      { href: "/projects", label: "Projects", icon: FolderKanban },
      { href: "/sales-orders", label: "Sales Orders", icon: FileText, perm: "so.view" },
      { href: "/running-bills", label: "Running Bills", icon: FileSpreadsheet, perm: "rabill.view" },
      { href: "/parties?type=client", label: "Clients", icon: Building2, perm: "parties.view" },
    ],
  },
  {
    title: "Purchases",
    links: [
      { href: "/material-planning", label: "Material Planning", icon: PackageSearch, perm: "mrp.view" },
      { href: "/purchase-orders", label: "Purchase Orders", icon: ShoppingCart, perm: "po.view" },
      { href: "/supplier-bills", label: "Supplier Bills", icon: FileCheck2, perm: "bills.view" },
      { href: "/parties?type=supplier", label: "Suppliers", icon: Truck, perm: "parties.view" },
    ],
  },
  {
    title: "Stock & products",
    links: [
      { href: "/stock", label: "Stock", icon: Warehouse, perm: "items.view" },
      { href: "/items", label: "Items / Products", icon: Boxes, perm: "items.view" },
      { href: "/brands", label: "Brands", icon: Tags, perm: "items.view" },
      { href: "/site-receipts", label: "Material Receipts", icon: PackageCheck, perm: "grn.view" },
      { href: "/challans", label: "Site Challans", icon: ScrollText, perm: "grn.view" },
    ],
  },
  {
    title: "Accounts",
    links: [
      { href: "/payments", label: "Payments & Receipts", icon: HandCoins, perm: "payments.view" },
      { href: "/accounts", label: "Project Accounts", icon: Wallet, perm: "accounts.view", hint: "Profit, billing & costs per project" },
      { href: "/reports", label: "Reports", icon: BarChart3, perm: "reports.commercial", hint: "Sales, purchase & stock reports" },
    ],
  },
];

/** The few "create" shortcuts worth a button on the dashboard; the header "+ New" menu has the rest. */
const CREATE_KEYS: QuickActionKey[] = ["project", "salesOrder", "po", "challan", "receiptIn"];

export default async function DashboardPage({ searchParams }: PageProps<"/dashboard">) {
  const user = await requireUser();
  const [d, stats] = await Promise.all([getDashboard(user), getShortcutStats(user)]);
  const denied = (await searchParams).denied === "1";

  const creates = CREATE_KEYS.map((k) => QUICK_ACTIONS.find((a) => a.key === k)).filter((a): a is (typeof QUICK_ACTIONS)[number] => !!a && can(user, a.perm));
  const links = LINK_GROUPS.flatMap((g) => g.links).filter((l) => !l.perm || can(user, l.perm));

  return (
    <>
      <PageHeader title={`Welcome, ${user.fullName.split(" ")[0]}`} description="Your shortcuts and what needs your attention." />
      {denied && <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">You do not have permission to open that page.</p>}

      {creates.length > 0 && (
        <div className="mb-6 flex flex-wrap gap-2" aria-label="Create new">
          {creates.map((a, i) => (
            <Button key={a.key} asChild size="sm" variant={i === 0 ? "default" : "outline"}>
              <Link href={a.href(null)}>
                <Plus /> {a.label}
              </Link>
            </Button>
          ))}
        </div>
      )}

      <MyWork user={user} />

      {links.length > 0 && (
        <nav aria-label="Shortcuts" className="mb-6">
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {links.map((l) => (
              <li key={l.href}>
                <Link
                  href={l.href}
                  className="group flex h-full min-h-16 items-start gap-3 rounded-xl border bg-card p-3 text-sm font-medium shadow-xs transition hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none sm:p-4"
                >
                  <div className="flex w-full flex-col gap-3">
                    <div className="flex items-center gap-3">
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary transition group-hover:bg-primary group-hover:text-primary-foreground">
                        <l.icon className="size-[18px]" aria-hidden />
                      </span>
                      <span className="min-w-0 leading-tight">{l.label}</span>
                    </div>
                    {stats[l.href] ? (
                      <div className="min-w-0">
                        <p className="flex items-baseline gap-1.5">
                          <span className={stats[l.href].alert ? "text-xl font-semibold tabular-nums text-amber-700 dark:text-amber-300" : "text-xl font-semibold tabular-nums"}>{stats[l.href].value}</span>
                          <span className="truncate text-xs font-normal text-muted-foreground">{stats[l.href].caption}</span>
                        </p>
                        {stats[l.href].detail && <p className="mt-0.5 truncate text-xs font-normal text-muted-foreground">{stats[l.href].detail}</p>}
                      </div>
                    ) : (
                      l.hint && <p className="text-xs font-normal text-muted-foreground">{l.hint}</p>
                    )}
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      )}

      <section className="overflow-hidden rounded-xl border bg-card" aria-label="Recent projects">
        <div className="flex items-center justify-between border-b px-5 py-3">
          <h2 className="text-sm font-semibold">Recent projects</h2>
          <Link href="/projects" className="text-xs text-primary hover:underline">All projects</Link>
        </div>
        {d.recentProjects.length ? (
          <ul className="divide-y">
            {d.recentProjects.map((p) => (
              <li key={p.id} className="flex items-center gap-3 px-5 py-2.5">
                <div className="min-w-0 flex-1">
                  <Link href={`/projects/${p.id}`} className="block truncate text-sm font-medium hover:text-primary hover:underline">{p.name}</Link>
                  <span className="block truncate text-xs text-muted-foreground">{p.siteAddress}</span>
                </div>
                <StatusBadge kind="project" status={p.status} />
                <span className="hidden w-24 text-right text-xs whitespace-nowrap text-muted-foreground sm:block">{formatDate(p.updatedAt)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="p-5"><EmptyState icon={FolderKanban} title="No projects yet" /></div>
        )}
      </section>
    </>
  );
}
