import { BookOpen } from "lucide-react";
import { RecordClientPaymentButton } from "@/components/payables/client-account";
import { SHOW_TALLY_RECORDS } from "@/lib/features";
import { can } from "@/lib/permissions/definitions";
import type { Metadata } from "next";
import Link from "next/link";
import { Money, Section } from "@/components/commercial/ui";
import { KpiDefinitions } from "@/components/insights/command-center";
import { PageHeader } from "@/components/shared/page-header";
import { EmptyState } from "@/components/shared/states";
import { UrlTabs } from "@/components/shared/url-tabs";
import { FilterBar, FilterSelect } from "@/components/tables/filters";
import { requirePagePermission } from "@/lib/auth/session";
import { formatDate } from "@/lib/format";
import { cmpMoney, formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { partyLedger, projectAccountsSummary } from "@/modules/insights/accounts";
import { accountsOverview } from "@/modules/insights/project-accounts";
import { KPI_HELP } from "@/modules/insights/finance";
import { partyOptions } from "@/modules/parties/service";
import { listProjectOptions } from "@/modules/projects/service";

export const metadata: Metadata = { title: "Accounts" };

const drCr = (v: string) => {
  const c = cmpMoney(v, "0");
  return c === 0 ? formatINR("0") : `${formatINR(c < 0 ? v.replace("-", "") : v)} ${c > 0 ? "Dr" : "Cr"}`;
};

export default async function AccountsPage({ searchParams }: PageProps<"/accounts">) {
  const user = await requirePagePermission("accounts.view");
  const sp = await searchParams;
  const partyId = typeof sp.partyId === "string" ? sp.partyId : undefined;
  const tab = sp.tab === "ledger" || partyId ? "ledger" : sp.tab === "projects" ? "projects" : "overview";
  return (
    <>
      <PageHeader
        title="Accounts"
        description="Operational project accounts and party ledgers, built from approved supplier bills, certified running bills, payments and notes. This is a sub-ledger for tracking, not a general ledger."
        breadcrumbs={[{ label: "Dashboard", href: "/dashboard" }, { label: "Accounts" }]}
        actions={can(user, "payments.manage") ? <RecordClientPaymentButton /> : undefined}
      />
      <UrlTabs current={tab} tabs={[{ key: "overview", label: "Overview" }, { key: "projects", label: "Project accounts" }, { key: "ledger", label: "Party ledger" }]} />
      {tab === "overview" ? (
        <Overview user={user} projectId={typeof sp.projectId === "string" ? sp.projectId : undefined} clientId={typeof sp.clientId === "string" ? sp.clientId : undefined} />
      ) : tab === "projects" ? (
        <ProjectsTable user={user} />
      ) : (
        <Ledger user={user} partyId={partyId} projectId={typeof sp.projectId === "string" ? sp.projectId : undefined} />
      )}
    </>
  );
}

type User = Awaited<ReturnType<typeof requirePagePermission>>;

type Fig = { label: string; value: string; href: string; help: string; tone?: "warn" | "good" };

function FigureGroup({ title, note, items }: { title: string; note?: string; items: Fig[] }) {
  return (
    <section className="rounded-xl border bg-card">
      <div className="border-b px-4 py-2.5">
        <h2 className="text-sm font-semibold">{title}</h2>
        {note && <p className="text-xs text-muted-foreground">{note}</p>}
      </div>
      <dl className="grid grid-cols-1 divide-y sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-3">
        {items.map((f) => (
          <Link key={f.label} href={f.href} title={f.help} className="group flex flex-col px-4 py-3 transition-colors hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none sm:border-b">
            <dt className="text-xs text-muted-foreground group-hover:text-foreground">{f.label}</dt>
            <dd className={cn("text-lg font-semibold tabular-nums", f.tone === "warn" && "text-amber-700 dark:text-amber-400", f.tone === "good" && "text-emerald-700 dark:text-emerald-400")}>{formatINR(f.value)}</dd>
          </Link>
        ))}
      </dl>
    </section>
  );
}

/**
 * Company accounts overview: every figure the project Accounts tab shows, summed over the projects the user may
 * see (or one project / one client), each a link to the records behind it. Warehouse / office purchases apart.
 */
async function Overview({ user, projectId, clientId }: { user: User; projectId?: string; clientId?: string }) {
  const [o, projects, clients] = await Promise.all([accountsOverview(user, { projectId, clientId }), listProjectOptions(user), partyOptions(user, "client")]);
  const t = o.totals;
  const pq = projectId ? `projectId=${projectId}` : "";
  const qs = (base: string, ...extra: string[]) => {
    const parts = [...extra, pq].filter(Boolean);
    return parts.length ? `${base}${base.includes("?") ? "&" : "?"}${parts.join("&")}` : base;
  };
  const cq = clientId ? `partyId=${clientId}` : "";
  const pos = (v: string | undefined) => !!v && cmpMoney(v, "0") > 0;
  const client: Fig[] = [
    { label: "Sales order value", value: t.salesOrderValue, href: qs("/sales-orders", "status=APPROVED", cq), help: "Confirmed sales orders (incl. GST) — the contract." },
    { label: "Material dispatched to site", value: t.materialDispatched, href: qs("/challans"), help: "Material sent to site at sales-order rates (incl. GST)." },
    { label: "Material received at site", value: t.materialReceived, href: qs("/site-receipts", "status=POSTED"), help: "Material received at site on posted receipts, at sales-order rates (incl. GST)." },
    { label: "Running bills", value: t.runningBills, href: qs("/running-bills"), help: "Running bills submitted to the client (this-bill value, incl. GST)." },
    { label: "Delivered, not yet billed (excl. GST)", value: t.deliveredNotBilled, href: qs("/running-bills/new"), help: "Material delivered (at sales-order rates) minus running bills raised, both excluding GST — ready to bill. Open to create the running bill.", tone: pos(t.deliveredNotBilled) ? "warn" : undefined },
    { label: "Contract not yet billed", value: t.unbilled, href: qs("/sales-orders", "status=APPROVED", cq), help: "Sales order value not yet on a running bill (delivered or not)." },
    ...(!SHOW_TALLY_RECORDS ? [] : [
    { label: "Tally invoices recorded", value: t.tallyInvoiceValue, href: qs("/invoice-records"), help: "Invoices raised in Tally and recorded here (references only — Tally is the official source)." },
    { label: "Credit notes", value: t.creditNotes, href: qs("/invoice-records"), help: "Client credit notes recorded against Tally invoices." },
    ] satisfies Fig[]),
    { label: "Client payments received", value: t.clientPaymentsReceived, href: qs("/payments", "direction=IN", cq), help: "Money received from clients (incl. TDS deducted by them).", tone: "good" },
    { label: "Client advances", value: t.clientAdvances, href: qs("/payments", "direction=IN", "advances=1", cq), help: "Money received beyond the running bills due — held as advance." },
    { label: "Client outstanding (running bills)", value: t.clientOutstanding, href: qs("/running-bills"), help: "Certified running bills minus the payments applied to them (oldest first).", tone: pos(t.clientOutstanding) ? "warn" : undefined },
    ...(!SHOW_TALLY_RECORDS ? [] : [
    { label: "Outstanding against Tally invoices", value: t.outstandingInvoice, href: qs("/invoice-records"), help: "Tally invoiced (less credit notes) minus money received. Indicative — invoices are never “paid” here.", tone: pos(t.outstandingInvoice) ? "warn" : undefined },
    ] satisfies Fig[]),
    { label: "Remaining contract payment", value: t.remainingContractPayment, href: qs("/sales-orders", "status=APPROVED", cq), help: "Contract value not yet received." },
  ];
  const supplier: Fig[] = [
    { label: "Purchase orders", value: t.poValue, href: qs("/purchase-orders"), help: "Committed purchase orders for these projects (incl. GST), including combined-PO lines allocated to them. Warehouse / office POs never count." },
    { label: "Supplier bills", value: t.supplierPurchases, href: qs("/supplier-bills"), help: "Approved supplier bills (incl. GST) for these projects." },
    { label: "Supplier payments", value: t.supplierPayments, href: qs("/payments", "direction=OUT"), help: "Money paid to suppliers for these projects." },
    { label: "Supplier advances", value: t.supplierAdvances, href: qs("/payments", "direction=OUT", "advances=1"), help: "Paid to suppliers but not yet matched to a bill." },
    { label: "Supplier outstanding", value: t.supplierOutstanding, href: qs("/supplier-bills", "view=unpaid"), help: "Approved supplier bills' net payable minus payments and notes.", tone: pos(t.supplierOutstanding) ? "warn" : undefined },
  ];
  const g = o.general;
  return (
    <div className="space-y-4">
      <FilterBar params={["projectId", "clientId"]}>
        <FilterSelect param="projectId" label="Project" options={projects.map((p) => ({ value: p.id, label: `${p.code} – ${p.name}` }))} />
        <FilterSelect param="clientId" label="Client" options={clients.map((c) => ({ value: c.id, label: c.name }))} />
      </FilterBar>
      <p className="text-xs text-muted-foreground">
        {o.projectCount} project{o.projectCount === 1 ? "" : "s"} · same figures as each project&apos;s Accounts tab · balances as of today · click any figure for the records behind it. Tally is the official source of invoice numbers and amounts; payments settle running bills oldest first.
      </p>
      <FigureGroup title="Client side" items={client} />
      <FigureGroup title="Supplier side (project purchases)" items={supplier} />
      {!projectId && !clientId && (
        <FigureGroup
          title="Warehouse & office purchases"
          note="Bought without a project — kept apart and never charged to project accounts. Stock reaches a project only when issued."
          items={[
            { label: "Purchase orders", value: g.poValue, href: "/purchase-orders", help: "Approved warehouse / office purchase orders (lines not allocated to a project)." },
            { label: "Supplier bills", value: g.supplierBills, href: "/supplier-bills", help: "Approved supplier bills with no project." },
            { label: "Supplier payments", value: g.supplierPayments, href: "/payments?direction=OUT", help: "Supplier payments with no project." },
            { label: "Supplier outstanding", value: g.supplierOutstanding, href: "/supplier-bills?view=unpaid", help: "Unpaid approved bills with no project.", tone: pos(g.supplierOutstanding) ? "warn" : undefined },
          ]}
        />
      )}
      {o.rows.length > 0 ? (
        <Section title="By project" bodyClassName="p-0">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-sm">
              <thead className="bg-muted/40 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Project</th>
                  {["Sales orders", "Running bills", "Received", "Client due", "Delivered, not billed", "Supplier bills", "Supplier due"].map((h) => (
                    <th key={h} className="px-3 py-2 text-right font-medium whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y">
                {o.rows.map((r) => {
                  const f = r.figures;
                  const p = `projectId=${r.project.id}`;
                  const cell = (v: string, href: string, warn = false) => (
                    <td className="px-3 py-2 text-right">
                      <Link href={href} className={cn("tabular-nums hover:underline", warn && cmpMoney(v, "0") > 0 && "text-amber-700 dark:text-amber-400")}>{formatINR(v)}</Link>
                    </td>
                  );
                  return (
                    <tr key={r.project.id} className="hover:bg-muted/30">
                      <td className="px-3 py-2">
                        <Link href={`/projects/${r.project.id}?tab=accounts`} className="font-medium hover:text-primary hover:underline">{r.project.code}</Link>
                        <div className="max-w-56 truncate text-xs text-muted-foreground">{r.project.name}{r.clients.length ? ` · ${r.clients.map((c) => c.name).join(", ")}` : ""}</div>
                      </td>
                      {cell(f.salesOrderValue, `/sales-orders?status=APPROVED&${p}`)}
                      {cell(f.runningBills, `/running-bills?${p}`)}
                      {cell(f.clientPaymentsReceived, `/payments?direction=IN&${p}`)}
                      {cell(f.clientOutstanding, `/running-bills?${p}`, true)}
                      {cell(f.deliveredNotBilled, `/running-bills/new?${p}`, true)}
                      {cell(f.supplierPurchases, `/supplier-bills?${p}`)}
                      {cell(f.supplierOutstanding, `/supplier-bills?view=unpaid&${p}`, true)}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>
      ) : (
        <EmptyState title="No matching projects" description="Change the project or client filter to see figures." />
      )}
    </div>
  );
}

async function ProjectsTable({ user }: { user: User }) {
  const { rows, totals } = await projectAccountsSummary(user);
  const cols = [
    ["contractValue", "Contract"],
    ["billed", "Billed"],
    ["received", "Received"],
    ["receivable", "Receivable"],
    ["committed", "Committed"],
    ["supplierBilled", "Supplier billed"],
    ["paid", "Paid"],
    ["payable", "Payable"],
    ["margin", "Margin"],
  ] as const;
  if (!rows.length) return <EmptyState title="No projects" description="Projects you can access appear here with their billing and payment position." />;
  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr>
              <th className="sticky left-0 bg-muted/40 px-3 py-2 text-left font-medium">Project</th>
              {cols.map(([k, l]) => (
                <th key={k} className="px-3 py-2 text-right font-medium whitespace-nowrap" title={KPI_HELP[k]}>
                  {l}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((r) => (
              <tr key={r.project.id} className="hover:bg-muted/30">
                <td className="sticky left-0 bg-card px-3 py-2">
                  <Link href={`/projects/${r.project.id}?tab=accounts`} className="font-medium hover:text-primary hover:underline">
                    {r.project.code}
                  </Link>
                  <div className="max-w-48 truncate text-xs text-muted-foreground">{r.project.name}</div>
                </td>
                {cols.map(([k]) => (
                  <td key={k} className={cn("px-3 py-2 text-right", (k === "receivable" || k === "payable") && cmpMoney(r[k], "0") > 0 && "text-amber-700 dark:text-amber-300", k === "margin" && cmpMoney(r[k], "0") < 0 && "text-rose-700 dark:text-rose-300")}>
                    <Money value={r[k]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t-2 bg-muted/30 font-semibold">
            <tr>
              <td className="sticky left-0 bg-muted/30 px-3 py-2">Total</td>
              {cols.map(([k]) => (
                <td key={k} className="px-3 py-2 text-right">
                  <Money value={totals[k]} />
                </td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>
      <KpiDefinitions items={cols.map(([k, l]) => ({ label: l, help: KPI_HELP[k] }))} />
    </div>
  );
}

async function Ledger({ user, partyId, projectId }: { user: User; partyId?: string; projectId?: string }) {
  const [parties, projects] = await Promise.all([partyOptions(user, "any"), listProjectOptions(user)]);
  const ledger = partyId ? await partyLedger(user, { partyId, projectId }).catch(() => null) : null;
  return (
    <div className="space-y-4">
      <FilterBar params={["partyId", "projectId"]}>
        <FilterSelect param="partyId" label="Party" allLabel="Choose…" options={parties.map((p) => ({ value: p.id, label: p.name }))} />
        <FilterSelect param="projectId" label="Project" options={projects.map((p) => ({ value: p.id, label: `${p.code} – ${p.name}` }))} />
      </FilterBar>
      {!ledger ? (
        <EmptyState icon={BookOpen} title="Choose a client or supplier" description="The ledger lists every approved supplier bill, certified running bill, payment, receipt and note with that party, with a running balance." />
      ) : (
        <Section
          title={`${ledger.party.name}${ledger.party.gstin ? ` · ${ledger.party.gstin}` : ""}`}
          actions={<span className="text-sm">Closing balance: <strong className="tabular-nums">{drCr(ledger.closing)}</strong></span>}
          bodyClassName="p-0"
        >
          <p className="border-b px-4 py-2 text-xs text-muted-foreground">Dr = the party owes us (receivable). Cr = we owe the party (payable). Debit: invoices, our payments, supplier notes. Credit: supplier bills, client receipts, client credit notes.</p>
          {ledger.entries.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">No approved transactions with this party yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Date</th>
                    <th className="px-3 py-2 text-left font-medium">Document</th>
                    <th className="px-3 py-2 text-left font-medium">Project</th>
                    <th className="px-3 py-2 text-left font-medium">Details</th>
                    <th className="px-3 py-2 text-right font-medium">Debit</th>
                    <th className="px-3 py-2 text-right font-medium">Credit</th>
                    <th className="px-3 py-2 text-right font-medium">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {ledger.entries.map((e) => (
                    <tr key={e.key}>
                      <td className="px-3 py-2 whitespace-nowrap">{formatDate(e.date)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <Link href={e.href} className="font-medium hover:text-primary hover:underline">
                          {e.number}
                        </Link>
                        <div className="text-xs text-muted-foreground">{e.type}</div>
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">{e.project ?? "—"}</td>
                      <td className="max-w-xs truncate px-3 py-2 text-muted-foreground">{e.description}</td>
                      <td className="px-3 py-2 text-right">{cmpMoney(e.debit, "0") ? <Money value={e.debit} /> : ""}</td>
                      <td className="px-3 py-2 text-right">{cmpMoney(e.credit, "0") ? <Money value={e.credit} /> : ""}</td>
                      <td className="px-3 py-2 text-right whitespace-nowrap tabular-nums">{drCr(e.balance)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t-2 bg-muted/30 font-semibold">
                  <tr>
                    <td className="px-3 py-2" colSpan={4}>
                      Total
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Money value={ledger.totalDebit} />
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Money value={ledger.totalCredit} />
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">{drCr(ledger.closing)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </Section>
      )}
    </div>
  );
}
