import type { Metadata } from "next";
import Link from "next/link";
import { RelatedDocs } from "@/components/commercial/related-docs";
import { DetailGrid, DocStatusBadge, Money, Section, ToneBadge } from "@/components/commercial/ui";
import { ActivityTimeline } from "@/components/documents/activity-timeline";
import { AttachmentsPanel } from "@/components/documents/attachments-panel";
import { RecordClientPaymentButton } from "@/components/payables/client-account";
import { NextStep } from "@/components/procurement/next-step";
import { projectCrumbs } from "@/components/projects/project-breadcrumbs";
import { InvoiceRecordActions, RecordCreditNoteDialog } from "@/components/sales/invoice-record-ui";
import { creditNoteContext } from "@/modules/sales/credit-note-record";
import { can as canDo } from "@/lib/permissions/definitions";
import { todayString } from "@/modules/inventory/serialize";
import { PageHeader } from "@/components/shared/page-header";
import { requirePagePermission } from "@/lib/auth/session";
import { formatDate, formatDateTime } from "@/lib/format";
import { cmpMoney, formatINR } from "@/lib/money";
import { orNotFound } from "@/lib/pages";
import { entityActivity } from "@/modules/documents/activity";
import { listAttachments } from "@/modules/documents/attachments";
import { BASIS_LABELS, getInvoiceRecord } from "@/modules/sales/invoice-record";

export const metadata: Metadata = { title: "Invoice" };

export default async function InvoiceRecordPage({ params }: PageProps<"/invoice-records/[invoiceId]">) {
  const user = await requirePagePermission("invoice.view");
  const { invoiceId } = await params;
  const { invoice: inv, can } = await orNotFound(getInvoiceRecord(user, invoiceId));
  const [files, activity] = await Promise.all([listAttachments(user, "client_invoice", inv.id), entityActivity(user, "client_invoice", inv.id)]);
  const hasDiff = cmpMoney(inv.discrepancy, "0") !== 0;
  const live = inv.status !== "CANCELLED";
  const creditCtx = live && canDo(user, "invoice.manage") && cmpMoney(inv.outstanding, "0") > 0 ? await creditNoteContext(user, { invoiceId: inv.id }) : null;
  const amounts: [string, string][] = [
    ["Taxable amount", inv.taxable],
    ...(cmpMoney(inv.igst, "0") > 0 ? [["IGST", inv.igst] as [string, string]] : [["CGST", inv.cgst] as [string, string], ["SGST", inv.sgst] as [string, string]]),
    ...(cmpMoney(inv.otherAdjustments, "0") !== 0 ? [["Other adjustments", inv.otherAdjustments] as [string, string]] : []),
  ];
  return (
    <>
      <PageHeader
        title={`Invoice ${inv.number}`}
        breadcrumbs={[...projectCrumbs(inv.project, "invoices", { label: "Invoice records", href: "/invoice-records" }), { label: inv.number }]}
        meta={
          <>
            <DocStatusBadge status={inv.status} />
            {inv.overdue && <ToneBadge tone="bad">Overdue</ToneBadge>}
            {hasDiff && live && <ToneBadge tone="warn">Difference reconciled</ToneBadge>}
            <span className="text-sm text-muted-foreground">
              FY {inv.financialYear} · {inv.party.name} · <Money value={inv.total} />
            </span>
          </>
        }
        actions={
          <>
            {can.receive && <RecordClientPaymentButton projectId={inv.project.id} partyId={inv.party.id} invoiceId={inv.id} soId={inv.so?.id} variant="default" />}
            {creditCtx && <RecordCreditNoteDialog ctx={creditCtx} presetInvoiceId={inv.id} today={todayString()} />}
            <InvoiceRecordActions id={inv.id} version={inv.version} can={can} />
          </>
        }
      />
      {live && cmpMoney(inv.outstanding, "0") > 0 && <NextStep tone={inv.overdue ? "warn" : "info"} title={`${formatINR(inv.outstanding)} outstanding`}>{inv.dueDate ? `Due ${formatDate(inv.dueDate)}.` : "No due date set."} Record each payment as it arrives — several payments may settle one invoice.</NextStep>}
      {live && cmpMoney(inv.outstanding, "0") === 0 && <NextStep tone="done" title="Fully settled" />}
      {inv.statusNote && <p className="mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-sm">Cancelled: {inv.statusNote}</p>}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <div className="min-w-0 space-y-4 xl:col-span-2">
          <Section title="Invoice (as in your accounting software)">
            <DetailGrid
              items={[
                { label: "Invoice number", value: <span className="font-semibold">{inv.number}</span> },
                { label: "Financial year", value: inv.financialYear },
                { label: "Invoice date / due", value: `${formatDate(inv.invoiceDate)} → ${formatDate(inv.dueDate)}` },
                { label: "Client", value: <Link className="hover:underline" href={`/parties/${inv.party.id}`}>{inv.party.name}</Link> },
                { label: "Project", value: <Link className="hover:underline" href={`/projects/${inv.project.id}?tab=accounts`}>{inv.project.code} – {inv.project.name}</Link> },
                { label: "Sales order", value: inv.so ? <Link className="hover:underline" href={`/sales-orders/${inv.so.id}`}>{inv.so.number}</Link> : "—" },
                { label: "Charges for", value: inv.basis ? `${BASIS_LABELS[inv.basis]}${inv.milestone ? ` — ${inv.milestone.label}` : ""}` : "—" },
                { label: "Recorded by", value: `${inv.recordedBy} · ${formatDateTime(inv.recordedAt)}` },
                { label: "Remarks", value: inv.remarks, wide: true },
              ]}
            />
            <div className="mt-4 flex justify-end">
              <dl className="w-80 space-y-1 text-sm">
                {amounts.map(([l, v]) => (
                  <div key={l} className="flex justify-between"><dt className="text-muted-foreground">{l}</dt><dd className="tabular-nums">{formatINR(v)}</dd></div>
                ))}
                <div className="flex justify-between border-t pt-1 text-base font-semibold"><dt>Invoice total</dt><dd className="tabular-nums">{formatINR(inv.total)}</dd></div>
                <div className="flex justify-between text-xs text-muted-foreground"><dt>Received</dt><dd className="tabular-nums">{formatINR(inv.received)}</dd></div>
                {cmpMoney(inv.adjusted, "0") > 0 && <div className="flex justify-between text-xs text-muted-foreground"><dt>Credit notes</dt><dd className="tabular-nums">{formatINR(inv.adjusted)}</dd></div>}
                <div className="flex justify-between font-medium"><dt>Outstanding</dt><dd className="tabular-nums">{formatINR(inv.outstanding)}</dd></div>
              </dl>
            </div>
          </Section>
          {hasDiff && (
            <Section title="Reconciliation">
              <p className="text-sm">
                The invoice differs from the linked WATCON amount by <span className="font-semibold">{formatINR(inv.discrepancy)}</span>. The invoice amounts were recorded unchanged.
              </p>
              <p className="mt-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">{inv.reconciliationNote}</p>
              <p className="mt-1 text-xs text-muted-foreground">Reconciled by {inv.reconciledBy ?? "—"}{inv.reconciledAt ? ` · ${formatDateTime(inv.reconciledAt)}` : ""}</p>
            </Section>
          )}
          {inv.runningBills.length > 0 && (
            <Section title="Running bills covered" bodyClassName="p-0">
              <ul className="divide-y text-sm">
                {inv.runningBills.map((b) => (
                  <li key={b.id} className="flex flex-wrap gap-x-4 px-4 py-2">
                    <Link className="font-medium hover:underline" href={`/running-bills/${b.id}`}>RA-{b.raNumber} · {b.number}</Link>
                    <span className="text-muted-foreground">bill value {formatINR(b.value)}{b.reversed ? " · reversed" : ""}</span>
                    <span className="ml-auto tabular-nums">{formatINR(b.amount)}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          <Section title="Payments against this invoice" bodyClassName="p-0">
            {inv.payments.length === 0 ? (
              <p className="px-4 py-4 text-sm text-muted-foreground">No payment allocated yet.</p>
            ) : (
              <ul className="divide-y text-sm">
                {inv.payments.map((a) => (
                  <li key={a.id} className="flex flex-wrap gap-x-4 px-4 py-2">
                    <Link className="font-medium hover:underline" href={`/payments/${a.payment.id}`}>{a.payment.number}</Link>
                    <span className="text-muted-foreground">{formatDate(a.payment.paymentDate)} · {a.payment.mode.replace(/_/g, " ").toLowerCase()}{a.payment.reference ? ` · ${a.payment.reference}` : ""}</span>
                    <span className="ml-auto tabular-nums">{formatINR(a.amount)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <ActivityTimeline items={activity} />
        </div>
        <div className="space-y-4">
          <RelatedDocs
            docs={[
              ...(inv.so ? [{ type: "Sales order", id: inv.so.id, number: inv.so.number, href: `/sales-orders/${inv.so.id}` }] : []),
              ...inv.runningBills.map((b) => ({ type: "Running bill", id: b.id, number: b.number, href: `/running-bills/${b.id}` })),
              ...inv.notes.map((n) => ({ type: n.noteType === "CREDIT" ? "Credit note" : "Debit note", id: n.id, number: `${n.number}${n.partyNoteRef ? ` (${n.partyNoteRef})` : ""}`, href: `/notes/${n.id}`, meta: formatINR(n.total) })),
            ]}
          />
          <AttachmentsPanel entityType="client_invoice" entityId={inv.id} data={files} currentUserId={user.id} defaultCategory="INVOICE_RECORD_FILE" />
        </div>
      </div>
    </>
  );
}
