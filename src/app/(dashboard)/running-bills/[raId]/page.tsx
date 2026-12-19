import type { Metadata } from "next";
import { can as can_ } from "@/lib/permissions/definitions";
import Link from "next/link";
import { RelatedDocs } from "@/components/commercial/related-docs";
import { DetailGrid, DocStatusBadge, Money, Section } from "@/components/commercial/ui";
import { AddressBlock } from "@/components/parties/address-block";
import { stateName } from "@/lib/gst";
import { ActivityTimeline } from "@/components/documents/activity-timeline";
import { AttachmentsPanel } from "@/components/documents/attachments-panel";
import { DocShare } from "@/components/documents/doc-share";
import { NextStep } from "@/components/procurement/next-step";
import { projectCrumbs } from "@/components/projects/project-breadcrumbs";
import { RaActions, RaBillPayButton } from "@/components/sales/actions";
import { CertifyForm, RaStepper } from "@/components/sales/ra-ui";
import { PageHeader } from "@/components/shared/page-header";
import { requirePagePermission } from "@/lib/auth/session";
import { formatDate, formatDateTime, formatQty } from "@/lib/format";
import { formatINR } from "@/lib/money";
import { orNotFound } from "@/lib/pages";
import { entityActivity } from "@/modules/documents/activity";
import { listAttachments } from "@/modules/documents/attachments";
import { getRaBill } from "@/modules/sales/ra-bill";
import { soRunningBillPreview } from "@/modules/sales/so-running-bill";
import { RecordCreditNoteDialog, RecordInvoiceButton } from "@/components/sales/invoice-record-ui";
import { creditNoteContext } from "@/modules/sales/credit-note-record";
import { SoRunningBillForm } from "@/components/sales/so-ra-ui";

export const metadata: Metadata = { title: "Running bill" };

export default async function RunningBillPage({ params }: PageProps<"/running-bills/[raId]">) {
  const user = await requirePagePermission("rabill.view");
  const { raId } = await params;
  const { bill, can, payments } = await orNotFound(getRaBill(user, raId));
  const [files, activity] = await Promise.all([listAttachments(user, "ra_bill", bill.id), entityActivity(user, "ra_bill", bill.id)]);
  // Tally records (Firestore): the actual invoice / credit note are made in Tally and only recorded here.
  const tallyOn = !!bill.soId && can_(user, "invoice.view");
  const creditCtx = tallyOn && bill.isFinal && can_(user, "invoice.manage") ? await creditNoteContext(user, { soId: bill.soId }) : null;
  const so = bill.basis === "SO";
  const st = bill.statement;
  const contract = bill.clientPo ? { type: "Client PO", id: bill.clientPo.id, number: bill.clientPo.number, label: `${bill.clientPo.clientPoNumber} (${bill.clientPo.number})`, href: `/client-pos/${bill.clientPo.id}` } : bill.salesOrder ? { type: "Sales order", id: bill.salesOrder.id, number: bill.salesOrder.number, label: bill.salesOrder.number, href: `/sales-orders/${bill.salesOrder.id}` } : null;
  const preview = so && can.refresh && bill.soId ? await soRunningBillPreview(user, bill.soId) : null;
  const share = `Running bill ${bill.number} (RA-${bill.raNumber})\n${contract ? `${contract.type}: ${contract.label}\n` : ""}Period: ${formatDate(bill.periodFrom)} to ${formatDate(bill.periodTo)}\nThis bill: ${formatINR(bill.netPayable)}${so || st.previousOutstanding !== "0.00" ? `\nPrevious outstanding: ${formatINR(st.previousOutstanding)}\nTotal payable: ${formatINR(st.totalPayable)}` : ""}\n\nThe PDF is attached.`;
  return (
    <>
      <PageHeader
        title={`${bill.number} · RA-${bill.raNumber}`}
        breadcrumbs={[...projectCrumbs(bill.project, "running-bills"), { label: bill.number }]}
        meta={
          <>
            <DocStatusBadge status={bill.status} />
            <span className="text-sm text-muted-foreground">
              {bill.party.name} · <Money value={bill.gross} />
            </span>
          </>
        }
        actions={
          <>
            <RaActions id={bill.id} version={bill.version} can={can} />
            {tallyOn && can_(user, "invoice.manage") && !["DRAFT", "INTERNAL_REVIEW", "CANCELLED"].includes(bill.status) && <RecordInvoiceButton soId={bill.soId} raBillId={bill.id} projectId={bill.projectId} basis="RUNNING_BILL" />}
            {creditCtx && <RecordCreditNoteDialog ctx={creditCtx} today={new Date().toISOString().slice(0, 10)} />}
            {["SUBMITTED", "DISPUTED", "CLIENT_CERTIFIED", "INVOICED", "PARTIALLY_PAID"].includes(bill.status) && can_(user, "payments.manage") && <RaBillPayButton id={bill.id} />}
            {can.certify && <CertifyForm id={bill.id} version={bill.version} lines={bill.lines.map((l) => ({ id: l.id, lineNo: l.ref.lineNo >= 10000 ? 0 : l.ref.lineNo, description: l.ref.kind === "TERM" ? `${l.ref.description} (1 lot = the full instalment)` : l.ref.description, unit: l.ref.unit, claimedQty: l.claimedQty, rate: l.rate }))} otherDeductions={bill.otherDeductions} deductionNotes={bill.deductionNotes} />}
            <DocShare type="ra_bill" id={bill.id} summary={share} phone={bill.party.whatsappNumber ?? bill.party.phone} email={bill.party.email} subject={`Running bill ${bill.number}`} />
          </>
        }
      />
      <RaStepper status={bill.status} />
      {bill.status === "DRAFT" && <NextStep title="Draft — check and submit to the client">{so ? (bill.billingMethod === "TERMS" ? "Check the payment milestones claimed, then press “Submit to client”. Milestones that fall due later (delivery, installation…) go on the next bill." : "Check the quantities, then press “Submit to client”. To bill anything dispatched since, open “Change quantities or deductions” below.") : "Check quantities against the measurement sheet, then press “Submit to client”."}</NextStep>}
      {bill.status === "INTERNAL_REVIEW" && <NextStep title="Submit to the client">It was waiting under the old review step — press “Submit to client”.</NextStep>}
      {bill.status === "SUBMITTED" && <NextStep tone="info" title="With the client">Share the PDF with the client. When the client accepts it, press “Client accepted” (or record their certification if they changed quantities) — the certified amount becomes receivable. Client payments settle running bills automatically, oldest first.</NextStep>}
      {bill.status === "DISPUTED" && <NextStep tone="warn" title="Disputed by the client">{bill.disputeNote ?? "Resolve the objection, then resubmit or record the certification."}</NextStep>}
      {bill.status === "CLIENT_CERTIFIED" && <NextStep title="Certified — receivable">The client accepted this bill: {formatINR(bill.netPayable)} is now receivable. Press “Record client payment” when the money arrives — it settles the bill automatically.</NextStep>}
      {bill.statusNote && <p className="mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-sm">{bill.statusNote}</p>}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <div className="min-w-0 space-y-4 xl:col-span-2">
          <Section title="Bill">
            <DetailGrid
              items={[
                { label: "Client", value: <Link className="hover:underline" href={`/parties/${bill.party.id}`}>{bill.party.name}</Link> },
                ...(bill.billTo ? [{ label: "Bill to", value: <AddressBlock a={bill.billTo} gstin /> }] : []),
                ...(bill.shipTo ? [{ label: "Ship to", value: <AddressBlock a={bill.shipTo} /> }] : []),
                ...(bill.placeOfSupply ? [{ label: "Place of supply", value: `${stateName(bill.placeOfSupply)} (${bill.placeOfSupply})` }] : []),
                { label: contract?.type ?? "Contract", value: contract ? <Link className="hover:underline" href={contract.href}>{contract.label}</Link> : "—" },
                ...(bill.isFinal ? [{ label: "Bill type", value: "Final bill" }] : []),
                { label: "Project", value: `${bill.project.code} – ${bill.project.name}` },
                { label: "Bill date", value: formatDate(bill.billDate) },
                { label: "Period", value: `${formatDate(bill.periodFrom)} → ${formatDate(bill.periodTo)}` },
                { label: "Prepared by", value: `${bill.createdBy.fullName} · ${formatDateTime(bill.createdAt)}` },
                { label: "Client certificate", value: bill.clientCertRef ? `${bill.clientCertRef} · ${formatDate(bill.clientCertDate)}${bill.certifiedBy ? ` · recorded by ${bill.certifiedBy.fullName}` : ""}` : "—" },
                { label: "Remarks", value: bill.remarks, wide: true },
              ]}
            />
          </Section>
          {so && (
            <Section title="Cumulative statement">
              <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
                {[[bill.billingMethod === "TERMS" ? "Previously billed value" : "Previous material value", st.previousValue], [bill.billingMethod === "TERMS" ? "This bill value" : "New material value", st.currentValue], ["Cumulative value", st.cumulativeValue], ["Previously billed", st.previousBilled], ["Current new billing (net)", st.currentBilling], ["Received to date", st.receivedToDate], ["Previous outstanding", st.previousOutstanding], ["Total payable", st.totalPayable]].map(([l, v]) => (
                  <div key={l}>
                    <dt className="text-xs text-muted-foreground">{l}</dt>
                    <dd className={l === "Total payable" ? "text-base font-semibold tabular-nums" : "font-medium tabular-nums"}>{formatINR(v)}</dd>
                  </div>
                ))}
              </dl>
              {payments && (
                <div className="mt-4 border-t pt-3">
                  <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Client payments</h4>
                  <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
                    {([["Paid on this bill", payments.paid, payments.certified ? "client payments applied, oldest bill first" : "applied once the client certifies it"], ["Outstanding on this bill", payments.outstanding, ""], ["Client advance held", payments.advanceHeld, "used automatically on the next certified bill"], ["Claims still outstanding", payments.claimsOutstanding, "this and earlier bills, after payments"], ["Remaining claim balance", payments.remainingClaim, "claims outstanding − advance held"]] as [string, string, string][]).map(([l, v, h]) => (
                      <div key={l}>
                        <dt className="text-xs text-muted-foreground">{l}</dt>
                        <dd className={l === "Remaining claim balance" ? "text-base font-semibold tabular-nums" : "font-medium tabular-nums"}>{formatINR(v)}</dd>
                        {h && <p className="text-[11px] text-muted-foreground">{h}</p>}
                      </div>
                    ))}
                  </dl>
                </div>
              )}
              <p className="mt-2 text-xs text-muted-foreground">Only this bill&apos;s net amount becomes a receivable once the client certifies it; previous outstanding is shown, never billed again.</p>
            </Section>
          )}
          <Section title={so ? "Items (previous / this bill / cumulative)" : "Measurements & amounts"} bodyClassName="p-0">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[860px] text-sm">
                <thead className="bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Item</th>
                    <th className="px-3 py-2 text-right font-medium">Contract</th>
                    <th className="px-3 py-2 text-right font-medium">Previous</th>
                    <th className="px-3 py-2 text-right font-medium">This bill</th>
                    <th className="px-3 py-2 text-right font-medium">Cumulative</th>
                    <th className="px-3 py-2 text-right font-medium">Rate</th>
                    <th className="px-3 py-2 text-right font-medium">Claimed</th>
                    <th className="px-3 py-2 text-right font-medium">Certified</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {bill.lines.map((l) => (
                    <tr key={l.id}>
                      <td className="px-3 py-2">
                        <div className="font-medium">{l.ref.lineNo < 10000 ? `${l.ref.lineNo}. ` : ""}{l.ref.description}</div>
                        <div className="text-xs text-muted-foreground">{[l.ref.kind === "TERM" ? "Payment term" : l.ref.kind === "SERVICE" ? "Service" : l.ref.kind === "INSTALLATION" ? "Installation" : null, so && l.ref.kind === "MATERIAL" ? `delivered ${formatQty(l.deliveredQty)}` : null, l.ref.boqRef && `BOQ ${l.ref.boqRef}`, l.measurementRef && `Measurement ${l.measurementRef}`, l.remarks].filter(Boolean).join(" · ")}</div>
                      </td>
                      {l.ref.kind === "TERM" ? (
                        // A payment-milestone instalment has no quantities: its share and the value it is taken of.
                        <>
                          <td className="px-3 py-2 text-right text-muted-foreground">—</td>
                          <td className="px-3 py-2 text-right text-muted-foreground">—</td>
                          <td className="px-3 py-2 text-right tabular-nums">{l.termPct ? `${l.termPct}%` : "—"}</td>
                          <td className="px-3 py-2 text-right text-muted-foreground">—</td>
                          <td className="px-3 py-2 text-right text-xs text-muted-foreground tabular-nums">{l.termBase ? `of ${formatINR(l.termBase)}` : "—"}</td>
                        </>
                      ) : (
                        <>
                          <td className="px-3 py-2 text-right tabular-nums">{formatQty(l.contractQty)} {l.ref.unit}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatQty(l.prevCertifiedQty)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatQty(l.certifiedQty ?? l.claimedQty)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatQty(l.cumulativeQty)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatINR(l.rate)}</td>
                        </>
                      )}
                      <td className="px-3 py-2 text-right tabular-nums"><Money value={l.claimedAmount} /></td>
                      <td className="px-3 py-2 text-right tabular-nums">{l.certifiedAmount ? <Money value={l.certifiedAmount} /> : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex justify-end border-t px-4 py-3">
              <dl className="w-80 space-y-1 text-sm">
                <div className="flex justify-between"><dt className="text-muted-foreground">{bill.certified ? "Certified value" : "Claimed value"}</dt><dd className="tabular-nums">{formatINR(bill.gross)}</dd></div>
                {bill.certified && bill.claimedAmount !== bill.certifiedAmount && <div className="flex justify-between text-xs text-muted-foreground"><dt>Originally claimed</dt><dd className="tabular-nums">{formatINR(bill.claimedAmount)}</dd></div>}
                <div className="flex justify-between"><dt className="text-muted-foreground">{bill.taxMode === "INTER" ? "IGST" : "CGST + SGST"}</dt><dd className="tabular-nums">{formatINR(bill.gstAmount)}</dd></div>
                {bill.retentionAmount !== "0.00" && <div className="flex justify-between"><dt className="text-muted-foreground">Retention ({Number(bill.retentionPct)}%)</dt><dd className="tabular-nums">− {formatINR(bill.retentionAmount)}</dd></div>}
                {bill.advanceRecovery !== "0.00" && <div className="flex justify-between"><dt className="text-muted-foreground">Advance recovery{bill.advanceRecoveryPct ? ` (${Number(bill.advanceRecoveryPct)}%)` : ""}</dt><dd className="tabular-nums">− {formatINR(bill.advanceRecovery)}</dd></div>}
                {bill.advanceRecoveryGst !== "0.00" && <p className="text-xs text-muted-foreground">GST above excludes {formatINR(bill.advanceRecoveryGst)} on the advance recovered — it was charged on the advance bill.</p>}
                {bill.otherDeductions !== "0.00" && <div className="flex justify-between"><dt className="text-muted-foreground">Other deductions</dt><dd className="tabular-nums">− {formatINR(bill.otherDeductions)}</dd></div>}
                <div className="flex justify-between border-t pt-1 text-base font-semibold"><dt>{so ? "This bill (net)" : "Net payable"}</dt><dd className="tabular-nums">{formatINR(bill.netPayable)}</dd></div>
                {bill.shortageCredit !== "0.00" && <div className="flex justify-between text-muted-foreground"><dt title="Material billed on earlier bills that never fully reached the site (damage / shortage). The credit note is made in your accounting software and recorded here.">{["DRAFT", "INTERNAL_REVIEW", "SUBMITTED", "DISPUTED", "CLIENT_CERTIFIED"].includes(bill.status) ? "Credit note required (shortage / damage)" : "Credit note for shortage / damage"}</dt><dd className="tabular-nums">− {formatINR(bill.shortageCredit)}</dd></div>}
                {(so || st.previousOutstanding !== "0.00") && <div className="flex justify-between text-muted-foreground"><dt>Previous outstanding</dt><dd className="tabular-nums">{formatINR(st.previousOutstanding)}</dd></div>}
                {(so || st.previousOutstanding !== "0.00") && <div className="flex justify-between font-semibold"><dt>Total payable</dt><dd className="tabular-nums">{formatINR(st.totalPayable)}</dd></div>}
              </dl>
            </div>
            {bill.deductionNotes && <p className="border-t px-4 py-2 text-xs text-muted-foreground">Deductions: {bill.deductionNotes}</p>}
          </Section>
          {so && bill.previousBills.length > 0 && (
            <Section title="Previous running bills" bodyClassName="p-0">
              <ul className="divide-y text-sm">
                {bill.previousBills.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center gap-x-3 px-4 py-2">
                    <Link href={`/running-bills/${p.id}`} className="font-medium hover:underline">RA-{p.raNumber} · {p.number}</Link>
                    <span className="text-muted-foreground">{formatDate(p.billDate)} · billed {formatINR(p.netPayable)}</span>
                    <span className="ml-auto tabular-nums">received {formatINR(p.received)} · <span className="font-medium">outstanding {formatINR(p.outstanding)}</span></span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {preview && bill.soId && (
            <details className="group rounded-xl border bg-card">
              <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-sm font-semibold">
                Change quantities or deductions
                <span className="text-xs font-normal text-muted-foreground group-open:hidden">Refresh this draft — picks up anything dispatched since</span>
              </summary>
              <div className="border-t p-4">
              <SoRunningBillForm soId={bill.soId} lines={preview.lines} statement={preview.statement} draftNumber={bill.number} initial={{ isFinal: bill.isFinal, retentionPct: String(Number(bill.retentionPct)), advanceRecovery: bill.advanceRecovery, advanceRecoveryPct: bill.advanceRecoveryPct, otherDeductions: bill.otherDeductions === "0.00" ? "" : bill.otherDeductions, deductionNotes: bill.deductionNotes ?? "", remarks: bill.remarks ?? "", claims: Object.fromEntries(bill.lines.filter((l) => l.soLineId).map((l) => [l.soLineId!, l.claimedQty])), skipTerms: preview.terms.filter((t) => Number(t.claimable) > 0 && !bill.lines.some((l) => (l as { termKey?: string }).termKey === t.key)).map((t) => t.key) }} method={preview.method} terms={preview.terms} finalTerms={preview.finalTerms} />
              </div>
            </details>
          )}
          <ActivityTimeline items={activity} />
        </div>
        <div className="space-y-4">
          <RelatedDocs
            docs={[
              ...(contract ? [{ type: contract.type, id: contract.id, number: contract.number, href: contract.href }] : []),
            ]}
          />
          <AttachmentsPanel entityType="ra_bill" entityId={bill.id} data={files} currentUserId={user.id} defaultCategory="MEASUREMENT_SHEET" />
        </div>
      </div>
    </>
  );
}
