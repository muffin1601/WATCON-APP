import { HandCoins } from "lucide-react";
import Link from "next/link";
import { Section } from "@/components/commercial/ui";
import { Button } from "@/components/ui/button";
import { formatDate } from "@/lib/format";
import { cmpMoney, formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import type { ClientAccount } from "@/modules/sales/client-account";

/** The one "Record client payment" entry point used across projects, orders, bills, invoices and accounts. */
export function RecordClientPaymentButton({ projectId, partyId, invoiceId, soId, label = "Record client payment", size = "sm", variant = "outline" }: { projectId?: string | null; partyId?: string | null; invoiceId?: string | null; soId?: string | null; label?: string; size?: "sm" | "default"; variant?: "outline" | "default" }) {
  const qs = new URLSearchParams({ direction: "IN" });
  if (projectId) qs.set("projectId", projectId);
  if (partyId) qs.set("partyId", partyId);
  if (invoiceId) qs.set("invoiceId", invoiceId);
  if (soId) qs.set("soId", soId);
  return (
    <Button asChild size={size} variant={variant}>
      <Link href={`/payments/new?${qs}`}>
        <HandCoins /> {label}
      </Link>
    </Button>
  );
}

/**
 * Sales-order / project financial summary (2026-12-01). The commercial stages of ONE obligation are shown side by
 * side and never added together: contract → delivered → payment claims (running bills) → actual invoiced value
 * → payments → outstanding / remaining. All amounts incl. GST.
 */
export function ClientAccountCard({ account, action, title = "Client account", originalValue }: { account: ClientAccount; action?: React.ReactNode; title?: string; originalValue?: string | null }) {
  const a = account;
  const so = a.scope === "SALES_ORDER";
  const revised = so && originalValue && cmpMoney(originalValue, a.contractValue) !== 0;
  type Row = { label: string; value: string; hint?: string; tone?: "bad" | "big" };
  const groups: { title: string; rows: Row[] }[] = [
    {
      title: "Contract value",
      rows: [
        ...(revised ? [{ label: "Sales order (original)", value: originalValue! }] : []),
        { label: so ? (revised ? "Confirmed order (revised)" : "Confirmed sales order") : "Confirmed sales orders", value: a.contractValue, tone: "big" as const },
      ],
    },
    {
      title: "Delivered value",
      rows: [
        { label: "Material dispatched", value: a.dispatchedValue, hint: "challans sent + direct deliveries, at order rates" },
        { label: "Received at site", value: a.receivedAtSiteValue, hint: "posted site receipts, at order rates" },
      ],
    },
    {
      title: "Payment claims",
      rows: [
        { label: "Running bills", value: a.runningBillTotal, hint: "each bill counted once (not cumulative)" },
        { label: "Running bills not yet invoiced", value: a.raNotInvoiced, hint: "make the invoice in your accounting software, then record it" },
      ],
    },
    {
      title: "Actual invoiced",
      rows: [
        { label: "Invoiced", value: a.recordInvoiced, tone: "big" },
        ...(cmpMoney(a.legacyInvoiced, "0") !== 0 ? [{ label: "Legacy WATCON invoices", value: a.legacyInvoiced, hint: "historical, before recording" }] : []),
        { label: "Remaining unbilled contract", value: a.unbilled, hint: "contract − invoiced" },
      ],
    },
    {
      title: "Payments",
      rows: [
        { label: "Client paid", value: a.paymentReceived, hint: "every rupee once", tone: "big" },
        { label: "Allocated to invoices", value: a.received },
        { label: "Unallocated advance", value: a.clientAdvances, hint: "not yet set against an invoice" },
      ],
    },
    {
      title: "Outstanding",
      rows: [
        { label: "Outstanding invoice amount", value: a.outstandingBilled, tone: "big" },
        ...(cmpMoney(a.creditNotes, "0") > 0 ? [{ label: "Credit notes applied", value: a.creditNotes, hint: "recorded; reduces what the client owes" }] : []),
        { label: "Overdue", value: a.overdue, tone: cmpMoney(a.overdue, "0") > 0 ? "bad" : undefined },
        { label: "Total remaining to receive", value: a.remainingContract, hint: "contract − client paid − credit notes", tone: "big" },
      ],
    },
  ];
  return (
    <Section title={title} actions={action}>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {groups.map((g) => (
          <div key={g.title} className="rounded-lg border p-3">
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{g.title}</h4>
            <dl className="space-y-1.5 text-sm">
              {g.rows.map((r) => (
                <div key={r.label}>
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="text-muted-foreground">{r.label}</dt>
                    <dd className={cn("tabular-nums font-medium", r.tone === "big" && "text-base font-semibold", r.tone === "bad" && "text-rose-700")}>{formatINR(r.value)}</dd>
                  </div>
                  {r.hint && <p className="text-[11px] text-muted-foreground">{r.hint}</p>}
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
      {a.discrepancies > 0 && <p className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">{a.discrepancies} invoice{a.discrepancies > 1 ? "s differ" : " differs"} from the WATCON amounts — see the reconciliation notes in the invoice register.</p>}
      {a.nextMilestone && (
        <p className="mt-3 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          Next payment milestone: <span className="font-medium">{a.nextMilestone.label}</span> ({a.nextMilestone.soNumber}) — {formatINR(a.nextMilestone.dueNow)} of {formatINR(a.nextMilestone.amount)} still to receive · {a.nextMilestone.trigger}
          {a.nextMilestone.dueDate ? ` · due ${formatDate(a.nextMilestone.dueDate)}` : ""}
        </p>
      )}
    </Section>
  );
}
