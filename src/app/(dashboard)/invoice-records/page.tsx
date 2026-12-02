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
  ["ISSUED", "Unpaid"],
  ["PARTIALLY_PAID", "Part paid"],
  ["PAID", "Paid"],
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
        title="Invoice records"
        description="External invoice register. Official invoices are made in your accounting software; WATCON records them, links them to sales orders and running bills, and tracks payments."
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
          { label: "Invoiced", value: formatINRCompact(s.invoiced), hint: `${s.count} live record${s.count === 1 ? "" : "s"}` },
          { label: "Received", value: formatINRCompact(s.received), tone: "good" },
          { label: "Outstanding", value: formatINRCompact(s.outstanding), tone: cmpMoney(s.outstanding, "0") > 0 ? "warn" : "default", href: `/invoice-records?outstanding=1${projectId ? `&projectId=${projectId}` : ""}` },
          { label: "Overdue", value: formatINRCompact(s.overdue), tone: cmpMoney(s.overdue, "0") > 0 ? "bad" : "default" },
          { label: "With differences", value: "View", href: "/invoice-records?discrepancy=1", hint: "reconciliation notes" },
        ]}
      />
      {s.legacyUnverified > 0 && (
        <p className="mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          {s.legacyUnverified} legacy invoice{s.legacyUnverified === 1 ? "" : "s"} generated earlier in WATCON {s.legacyUnverified === 1 ? "has" : "have"} no verified invoice reference.{" "}
          <Link className="font-medium text-primary hover:underline" href={`/client-invoices${projectId ? `?projectId=${projectId}` : ""}`}>
            Open legacy invoices
          </Link>{" "}
          and use “Link invoice” after checking each one. They are kept as they are.
        </p>
      )}
      <FilterBar params={["projectId", "q", "status", "fy", "outstanding", "discrepancy"]}>
        <FilterSelect param="projectId" label="Project" allLabel="All my projects" options={projects.map((p) => ({ value: p.id, label: `${p.code} – ${p.name}` }))} />
        <SearchInput placeholder="Search invoice number, client or order…" />
        <FilterSelect param="status" label="Status" options={STATUS.map(([value, label]) => ({ value, label }))} />
        <FilterSelect param="outstanding" label="Payment" allLabel="All" options={[{ value: "1", label: "Outstanding" }]} />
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
              <th className="px-3 py-2 text-right font-medium">Received</th>
              <th className="px-3 py-2 text-right font-medium">Outstanding</th>
              <th className="px-3 py-2 text-left font-medium">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {r.rows.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-10 text-center text-muted-foreground">
                  No invoice records recorded yet. Make the invoice in your accounting software, then use “Record invoice”.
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
                    {x.runningBills.length ? x.runningBills.map((b, i) => (<span key={b.id}>{i ? ", " : ""}<Link className="hover:underline" href={`/running-bills/${b.id}`}>RA-{b.raNumber}</Link></span>)) : x.basis ? BASIS_LABELS[x.basis as InvoiceBasis] : ""}
                  </div>
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{formatINR(x.total)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatINR(x.received)}</td>
                <td className="px-3 py-2 text-right font-medium tabular-nums">{formatINR(x.outstanding)}</td>
                <td className="space-x-1 px-3 py-2">
                  <DocStatusBadge status={x.status} />
                  {x.overdue && <ToneBadge tone="bad">Overdue</ToneBadge>}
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
