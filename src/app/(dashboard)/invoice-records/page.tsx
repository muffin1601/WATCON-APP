import type { Metadata } from "next";
import Link from "next/link";
import { DocStatusBadge, SummaryCards, ToneBadge } from "@/components/commercial/ui";
import { RecordClientPaymentButton } from "@/components/payables/client-account";
import { RecordInvoiceButton } from "@/components/sales/invoice-record-ui";
import { PageHeader } from "@/components/shared/page-header";
import { FilterBar, FilterSelect, SearchInput } from "@/components/tables/filters";
import { Pagination } from "@/components/tables/pagination";
import { requirePagePermission } from "@/lib/auth/session";
import { formatDate } from "@/lib/format";
import { cmpMoney, formatINR, formatINRCompact } from "@/lib/money";
import { can } from "@/lib/permissions/definitions";
import { listProjectOptions } from "@/modules/projects/service";
import { BASIS_LABELS, listInvoiceRecords, type InvoiceBasis } from "@/modules/sales/invoice-record";

export const metadata: Metadata = { title: "Invoice records" };

const STATUS = [
  ["ISSUED", "Recorded"],
  ["CANCELLED", "Cancelled"],
] as const;

export default async function InvoiceRecordsPage({ searchParams }: PageProps<"/invoice-records">) {
  const user = await requirePagePermission("invoice.view");
  const sp = await searchParams;
  const [r, projects] = await Promise.all([listInvoiceRecords(user, sp), listProjectOptions(user)]);
  const projectId = r.query.projectId;
  const s = r.summary;
  return (
    <>
      <PageHeader
        title="Tally invoice records"
        description="Tally invoice register. Official invoices are made in Tally; WATCON records them as references and links them to sales orders and running bills. Money received is recorded as client payments."
        breadcrumbs={[{ label: "Dashboard", href: "/dashboard" }, { label: "Invoice records" }]}
        actions={
          <>
            {can(user, "payments.manage") && <RecordClientPaymentButton projectId={projectId} />}
            {can(user, "invoice.manage") && <RecordInvoiceButton projectId={projectId} variant="default" />}
          </>
        }
      />
      <SummaryCards
        items={[
          { label: "Tally invoice value", value: formatINRCompact(s.invoiced), hint: `${s.count} live record${s.count === 1 ? "" : "s"}` },
          { label: "Advance invoiced, payment not received", value: formatINRCompact(s.advanceNotReceived), tone: cmpMoney(s.advanceNotReceived, "0") > 0 ? "warn" : "default", hint: "not counted as money received" },
          { label: "With differences", value: String(s.withDifferences), href: "/invoice-records?discrepancy=1", hint: "reconciliation notes" },
        ]}
      />
      <FilterBar params={["projectId", "q", "status", "fy", "discrepancy"]}>
        <FilterSelect param="projectId" label="Project" allLabel="All my projects" options={projects.map((p) => ({ value: p.id, label: `${p.code} – ${p.name}` }))} />
        <SearchInput placeholder="Search invoice number, client or order…" />
        <FilterSelect param="status" label="Status" options={STATUS.map(([value, label]) => ({ value, label }))} />
      </FilterBar>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full min-w-[960px] text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Invoice</th>
              <th className="px-3 py-2 text-left font-medium">Date / due</th>
              <th className="px-3 py-2 text-left font-medium">Client · project</th>
              <th className="px-3 py-2 text-left font-medium">Sales order · for</th>
              <th className="px-3 py-2 text-right font-medium">Total</th>
              <th className="px-3 py-2 text-left font-medium">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {r.rows.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-10 text-center text-muted-foreground">
                  No invoice records recorded yet. Make the invoice in Tally, then use “Record invoice”.
                </td>
              </tr>
            )}
            {r.rows.map((x) => (
              <tr key={x.id} className="align-top">
                <td className="px-3 py-2">
                  <Link href={`/invoice-records/${x.id}`} className="font-medium hover:text-primary hover:underline">{x.number}</Link>
                  <div className="text-xs text-muted-foreground">FY {x.financialYear}</div>
                </td>
                <td className="px-3 py-2 tabular-nums">
                  {formatDate(x.invoiceDate)}
                  <div className="text-xs text-muted-foreground">due {formatDate(x.dueDate)}</div>
                </td>
                <td className="px-3 py-2">
                  {x.party.name}
                  <div className="text-xs text-muted-foreground"><Link className="hover:underline" href={`/projects/${x.project.id}?tab=accounts`}>{x.project.code}</Link></div>
                </td>
                <td className="px-3 py-2">
                  {x.so ? <Link className="hover:underline" href={`/sales-orders/${x.so.id}`}>{x.so.number}</Link> : "—"}
                  <div className="text-xs text-muted-foreground">
                    {x.runningBills.length ? `${x.runningBills.length} running bill${x.runningBills.length === 1 ? "" : "s"}` : x.basis ? BASIS_LABELS[x.basis as InvoiceBasis] : ""}
                  </div>
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{formatINR(x.total)}</td>
                <td className="space-x-1 px-3 py-2">
                  <DocStatusBadge status={x.status} />
                  {x.advanceNote && <ToneBadge tone="warn">{x.advanceNote}</ToneBadge>}
                  {cmpMoney(x.discrepancy, "0") !== 0 && x.status !== "CANCELLED" && <ToneBadge tone="warn">Difference</ToneBadge>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination total={r.total} page={r.page} pageSize={r.pageSize} />
    </>
  );
}
