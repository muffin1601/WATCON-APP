"use client";

import { Loader2, RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Field, FormSection } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { formatQty } from "@/lib/format";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { generateSoRunningBillAction } from "@/modules/sales/actions";

export type SoBillLine = { soLineId: string; lineNo: number; kind: "MATERIAL" | "SERVICE" | "INSTALLATION"; description: string; unit: string; contractQty: string; delivered: string; billed: string; billable: string; rate: string; gstRate: string };
export type SoStatementView = { previousValue: string; previousBilled: string; previousOutstanding: string; receivedToDate: string; advanceAvailable: string; advanceMode?: "NONE" | "BILLED" | "RECEIPTS"; advanceRecoveryPct?: string | null; hasFinal: boolean; finalShortageCredit?: string; finalShortageNote?: string | null };
/** A payment-term instalment the order can claim (see billing-terms). */
export type TermClaimView = { key: string; label: string; trigger: string; scope: "PER_ITEM" | "TOTAL"; soLineId: string | null; lineNo: number; description: string; gstRate: string; base: string; pct: string; full: string; due: string; claimed: string; claimable: string; reason: string };

const QTY = /^\d{1,11}(\.\d{1,3})?$/;
const KIND: Record<SoBillLine["kind"], string> = { MATERIAL: "Material", SERVICE: "Service", INSTALLATION: "Installation" };

/**
 * Generate / refresh a cumulative running bill for a sales order. Material defaults to everything
 * delivered and not yet billed; services / installation default to 0 (the rest on a final bill).
 * The server re-derives every figure and enforces the contract and delivery limits.
 */
export function SoRunningBillForm({ soId, lines: allLines, statement, initial, draftNumber, method = "DELIVERY", terms = [], finalTerms = [] }: { soId: string; lines: SoBillLine[]; statement: SoStatementView; initial?: { isFinal: boolean; retentionPct: string; advanceRecovery: string; advanceRecoveryPct?: string | null; otherDeductions: string; deductionNotes: string; remarks: string; claims: Record<string, string>; skipTerms?: string[] }; draftNumber?: string | null; method?: "DELIVERY" | "TERMS"; terms?: TermClaimView[]; finalTerms?: TermClaimView[] }) {
  const router = useRouter();
  const byTerms = method === "TERMS";
  // Payment-terms billing claims instalments only: delivered quantity is never billed by quantity.
  const lines = byTerms ? [] : allLines;
  const [isFinal, setFinal] = useState(initial?.isFinal ?? false);
  const [skip, setSkip] = useState<Set<string>>(() => new Set(initial?.skipTerms ?? []));
  const termRows = (isFinal && byTerms ? finalTerms : terms).filter((t) => Number(t.claimable) > 0);
  const waiting = byTerms ? terms.filter((t) => Number(t.claimable) <= 0 && Number(t.due) < Number(t.full)) : [];
  const termValue = termRows.filter((t) => !skip.has(t.key)).reduce((a, t) => a + Number(t.claimable), 0);
  const claimsAdvance = termRows.some((t) => !skip.has(t.key) && ["ADVANCE", "ON_ORDER", "ON_DRAWINGS"].includes(t.trigger));
  const [claims, setClaims] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.soLineId, initial?.claims[l.soLineId] ?? (l.kind === "MATERIAL" ? l.billable : "0")])));
  // Advance recovery: a % of this bill's value (default: the order's previous bill's %), or a fixed ₹ amount.
  const startPct = initial ? initial.advanceRecoveryPct : (statement.advanceRecoveryPct ?? null);
  const [advMode, setAdvMode] = useState<"pct" | "amount">(initial && !initial.advanceRecoveryPct && initial.advanceRecovery && Number(initial.advanceRecovery) > 0 ? "amount" : "pct");
  const [advPct, setAdvPct] = useState(startPct ? String(Number(startPct)) : "");
  const [v, setV] = useState({ retentionPct: initial?.retentionPct ?? "0", advanceRecovery: initial?.advanceRecovery && Number(initial.advanceRecovery) > 0 ? initial.advanceRecovery : "", otherDeductions: initial?.otherDeductions ?? "", deductionNotes: initial?.deductionNotes ?? "", remarks: initial?.remarks ?? "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const value = (l: SoBillLine) => (QTY.test(claims[l.soLineId] ?? "") ? Number(claims[l.soLineId]) * Number(l.rate) : 0);
  const qtyValue = lines.reduce((a, l) => a + value(l), 0);
  const current = qtyValue + termValue;
  const bad = lines.filter((l) => !QTY.test(claims[l.soLineId] ?? "0") || Number(claims[l.soLineId]) > Number(l.billable));
  const available = Number(statement.advanceAvailable);
  const noRecovery = statement.advanceMode === "NONE" || claimsAdvance;
  const advPreview = noRecovery ? 0 : Math.min(isFinal ? available : advMode === "pct" ? (qtyValue * (Number(advPct) || 0)) / 100 : Number(v.advanceRecovery) || 0, available, qtyValue);

  async function submit() {
    setBusy(true);
    const res = await callAction(generateSoRunningBillAction, { soId, isFinal, ...v, advanceRecovery: advMode === "amount" && !noRecovery ? v.advanceRecovery : "", advanceRecoveryPct: advMode === "pct" && !noRecovery ? advPct : "", lines: lines.map((l) => ({ soLineId: l.soLineId, claimedQty: claims[l.soLineId] || "0" })), skipTerms: [...skip] });
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      toast.error(res.error);
      return;
    }
    toast.success(res.data.consolidated ? `Draft ${res.data.number} refreshed with everything unbilled so far.` : `Running bill ${res.data.number} prepared as a draft.`);
    router.push(`/running-bills/${res.data.id}`);
    router.refresh();
  }

  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-3 rounded-xl border bg-card p-4 text-sm md:grid-cols-4">
        <Stat label="Previously billed value" value={formatINR(statement.previousValue)} />
        <Stat label={byTerms ? "This bill value (milestones due)" : termRows.length ? "This bill value (advance + delivered)" : "This bill value (material + installation)"} value={formatINR(current.toFixed(2))} strong />
        <Stat label="Cumulative value" value={formatINR((Number(statement.previousValue) + current).toFixed(2))} />
        <Stat label="Previous outstanding" value={formatINR(statement.previousOutstanding)} />
        <Stat label="Previous bills — net payable" value={formatINR(statement.previousBilled)} />
        <Stat label="Received to date" value={formatINR(statement.receivedToDate)} />
        {byTerms ? <Stat label="Billing method" value="Payment milestones" /> : <Stat label="Advance to recover" value={formatINR(statement.advanceAvailable)} />}
        {byTerms ? <Stat label="Milestones not due yet" value={formatINR(terms.reduce((a, t) => a + Math.max(0, Number(t.full) - Number(t.due)), 0).toFixed(2))} /> : <Stat label="Installation & services still to bill" value={formatINR(lines.filter((l) => l.kind !== "MATERIAL").reduce((a, l) => a + Number(l.billable) * Number(l.rate), 0).toFixed(2))} />}
      </dl>
      {draftNumber && <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">Draft {draftNumber} already exists — saving refreshes it (one draft per sales order), so nothing is billed twice.</p>}

      {(termRows.length > 0 || waiting.length > 0) && <TermsTable rows={termRows} waiting={waiting} skip={skip} setSkip={setSkip} advanceBill={!byTerms} />}

      <LinesTable
        title="Material"
        note="Billed on dispatch: everything sent to site and not billed yet is filled in."
        rows={lines.map((l, i) => ({ l, i })).filter(({ l }) => l.kind === "MATERIAL")}
        claims={claims}
        setClaims={setClaims}
        errors={errors}
        value={value}
      />
      {lines.some((l) => l.kind !== "MATERIAL") && (
        <LinesTable
          title="Installation & services"
          note="Not billed automatically — enter the quantity installed / done since the last bill, or use “Bill all”."
          highlight
          rows={lines.map((l, i) => ({ l, i })).filter(({ l }) => l.kind !== "MATERIAL")}
          claims={claims}
          setClaims={setClaims}
          errors={errors}
          value={value}
        />
      )}
      {errors.lines && <p className="text-sm text-destructive">{errors.lines}</p>}

      <FormSection title="Deductions & notes" description="Retention, advance recovery and other deductions reduce this bill's net amount. Advance recovery is automatic when left empty.">
        <Field id="so-ra-ret" label="Retention %" error={errors.retentionPct}><Input id="so-ra-ret" inputMode="decimal" value={v.retentionPct} onChange={(e) => setV({ ...v, retentionPct: e.target.value })} /></Field>
        {statement.advanceMode !== "NONE" && <Field
          id="so-ra-adv"
          label="Advance recovery"
          error={errors.advanceRecoveryPct ?? errors.advanceRecovery}
          help={claimsAdvance ? "This bill claims the advance, so nothing is recovered on it." : available > 0 ? (statement.advanceMode === "BILLED" ? `${formatINR(advPreview.toFixed(2))} of the billed advance recovered on this bill (its GST is taken off too) · ${formatINR(statement.advanceAvailable)} still to recover. % of the delivered value on this bill.` : isFinal ? `Final bill: recovers the remaining advance (${formatINR(advPreview.toFixed(2))}).` : `${formatINR(advPreview.toFixed(2))} on this bill · ${formatINR(statement.advanceAvailable)} still to recover.${advMode === "pct" ? " % of this bill's value before GST." : ""}`) : "No advance to recover — mark a client receipt as an advance to recover it here."}
        >
          <div className="flex gap-2">
            <select aria-label="Advance recovery as" className="h-9 rounded-md border bg-card px-2 text-sm" value={advMode} disabled={isFinal || noRecovery} onChange={(e) => setAdvMode(e.target.value as "pct" | "amount")}>
              <option value="pct">% of bill</option>
              <option value="amount">₹ amount</option>
            </select>
            {advMode === "pct" ? (
              <Input id="so-ra-adv" inputMode="decimal" placeholder="e.g. 10" disabled={isFinal || noRecovery} value={advPct} onChange={(e) => setAdvPct(e.target.value)} />
            ) : (
              <Input id="so-ra-adv" inputMode="decimal" placeholder="Automatic" disabled={isFinal || noRecovery} value={v.advanceRecovery} onChange={(e) => setV({ ...v, advanceRecovery: e.target.value })} />
            )}
          </div>
        </Field>}
        <Field id="so-ra-oth" label="Other deductions ₹" error={errors.otherDeductions}><Input id="so-ra-oth" inputMode="decimal" value={v.otherDeductions} onChange={(e) => setV({ ...v, otherDeductions: e.target.value })} /></Field>
        <Field id="so-ra-dn" label="Deduction notes"><Input id="so-ra-dn" value={v.deductionNotes} onChange={(e) => setV({ ...v, deductionNotes: e.target.value })} /></Field>
        <Field id="so-ra-rem" label="Remarks" className="sm:col-span-2"><Textarea id="so-ra-rem" rows={2} value={v.remarks} onChange={(e) => setV({ ...v, remarks: e.target.value })} /></Field>
        <label className="flex items-center gap-2 text-sm sm:col-span-2">
          <Checkbox checked={isFinal} onCheckedChange={(c) => { const f = c === true; setFinal(f); if (f) setClaims(Object.fromEntries(lines.map((l) => [l.soLineId, l.billable]))); }} />
          {byTerms ? "Final bill — claims whatever is left of every payment milestone, so the bills add up to the order value. No further bills after it." : "Final bill — bills everything still billable (incl. services / installation) and recovers the remaining advance. No further bills after it."}
        </label>
        {isFinal && Number(statement.finalShortageCredit ?? 0) > 0 && (
          <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 sm:col-span-2 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
            Credit note required in your accounting software: about {formatINR(statement.finalShortageCredit!)} for material billed earlier that never fully reached the site. WATCON does not create it — record its number, date, amount and document once it is made. {statement.finalShortageNote}
          </p>
        )}
      </FormSection>

      <div className="flex justify-end">
        <Button disabled={busy || bad.length > 0 || current <= 0} onClick={submit}>
          {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />} {draftNumber ? "Refresh draft bill" : "Prepare running bill"}
        </Button>
      </div>
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("tabular-nums", strong ? "text-base font-semibold" : "font-medium")}>{value}</dd>
    </div>
  );
}

type Row = { l: SoBillLine; i: number };

/** One group of bill lines (material, or installation & services) with its own header and quick fills. */
function LinesTable({ title, note, rows, claims, setClaims, errors, value, highlight = false }: { title: string; note: string; rows: Row[]; claims: Record<string, string>; setClaims: React.Dispatch<React.SetStateAction<Record<string, string>>>; errors: Record<string, string>; value: (l: SoBillLine) => number; highlight?: boolean }) {
  if (!rows.length) return null;
  const billable = rows.filter(({ l }) => Number(l.billable) > 0);
  const fill = (to: "all" | "none") => setClaims((c) => ({ ...c, ...Object.fromEntries(rows.map(({ l }) => [l.soLineId, to === "all" ? l.billable : "0"])) }));
  const subtotal = rows.reduce((a, { l }) => a + value(l), 0);
  const service = rows.some(({ l }) => l.kind !== "MATERIAL");
  return (
    <section className={cn("overflow-hidden rounded-xl border bg-card", highlight && billable.length > 0 && "border-amber-300 dark:border-amber-800")}>
      <div className={cn("flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2", highlight && billable.length > 0 && "bg-amber-50 dark:bg-amber-950/30")}>
        <div>
          <h3 className="text-sm font-semibold">
            {title} <span className="font-normal text-muted-foreground">· this bill {formatINR(subtotal.toFixed(2))}</span>
          </h3>
          <p className="text-xs text-muted-foreground">{note}</p>
        </div>
        {billable.length > 0 && (
          <div className="flex gap-2">
            <Button type="button" size="sm" variant={highlight ? "default" : "outline"} onClick={() => fill("all")}>
              Bill all {title.toLowerCase()}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => fill("none")}>
              Clear
            </Button>
          </div>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr>
              <th className="px-2 py-2 text-left font-medium">Item</th>
              <th className="px-2 py-2 text-right font-medium">Order qty</th>
              <th className="px-2 py-2 text-right font-medium" title={service ? "Installation and services are not tied to dispatch" : "Sent on dispatched site challans (less shortage / damage), direct deliveries to site, or delivered to the client"}>{service ? "—" : "Dispatched"}</th>
              <th className="px-2 py-2 text-right font-medium">Billed before</th>
              <th className="px-2 py-2 text-right font-medium">Can bill now</th>
              <th className="w-40 px-2 py-2 text-right font-medium">This bill</th>
              <th className="px-2 py-2 text-right font-medium">Rate</th>
              <th className="px-2 py-2 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map(({ l, i }) => {
              const q = claims[l.soLineId] ?? "";
              const over = QTY.test(q) && Number(q) > Number(l.billable);
              const pending = l.kind !== "MATERIAL" && Number(l.billable) > 0 && !(Number(q) > 0);
              return (
                <tr key={l.soLineId} className="align-top">
                  <td className="px-2 py-2">
                    <div className="font-medium">{l.lineNo}. {l.description}</div>
                    <div className="text-xs text-muted-foreground">
                      {KIND[l.kind]} · GST {Number(l.gstRate)}%{pending && <span className="ml-1 text-amber-700 dark:text-amber-300">· {formatQty(l.billable)} {l.unit} not billed yet</span>}
                    </div>
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums">{formatQty(l.contractQty)} <span className="text-xs text-muted-foreground">{l.unit}</span></td>
                  <td className="px-2 py-2 text-right tabular-nums">{l.kind === "MATERIAL" ? formatQty(l.delivered) : "—"}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{formatQty(l.billed)}</td>
                  <td className="px-2 py-2 text-right font-medium tabular-nums">{formatQty(l.billable)}</td>
                  <td className="px-2 py-2">
                    <div className="flex items-center justify-end gap-1">
                      {l.kind !== "MATERIAL" && Number(l.billable) > 0 && (
                        <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-xs" onClick={() => setClaims((c) => ({ ...c, [l.soLineId]: l.billable }))} title="Bill everything still billable on this line">
                          All
                        </Button>
                      )}
                      <Input aria-label={`Bill quantity for ${l.description}`} inputMode="decimal" className={cn("w-24 text-right", over && "border-destructive")} value={q} onChange={(e) => setClaims((c) => ({ ...c, [l.soLineId]: e.target.value }))} aria-invalid={over || !!errors[`lines.${i}.claimedQty`]} />
                    </div>
                    {(over || errors[`lines.${i}.claimedQty`]) && <p className="mt-1 text-right text-xs text-destructive">{errors[`lines.${i}.claimedQty`] ?? `Max ${formatQty(l.billable)}`}</p>}
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums">{formatINR(l.rate)}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{formatINR(value(l).toFixed(2))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Payment-term instalments due on this bill (tick to include), and — payment-terms billing — those not due yet. */
function TermsTable({ rows, waiting, skip, setSkip, advanceBill }: { rows: TermClaimView[]; waiting: TermClaimView[]; skip: Set<string>; setSkip: React.Dispatch<React.SetStateAction<Set<string>>>; advanceBill: boolean }) {
  const total = rows.filter((t) => !skip.has(t.key)).reduce((a, t) => a + Number(t.claimable), 0);
  const toggle = (key: string, on: boolean) => setSkip((s) => {
    const n = new Set(s);
    if (on) n.delete(key);
    else n.add(key);
    return n;
  });
  return (
    <section className="overflow-hidden rounded-xl border bg-card">
      <div className="border-b px-3 py-2">
        <h3 className="text-sm font-semibold">
          {advanceBill ? "Advance (payment milestones)" : "Payment milestones due"} <span className="font-normal text-muted-foreground">· this bill {formatINR(total.toFixed(2))}</span>
        </h3>
        <p className="text-xs text-muted-foreground">{advanceBill ? "Claimed with GST on this first bill; later bills recover it from the delivered value." : "Each milestone's share as it falls due, per item or on the order total (set on the order's payment milestones). GST is added at each line's rate."}</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr>
              <th className="w-10 px-2 py-2" />
              <th className="px-2 py-2 text-left font-medium">Milestone</th>
              <th className="px-2 py-2 text-right font-medium">On value</th>
              <th className="px-2 py-2 text-right font-medium">Milestone amount</th>
              <th className="px-2 py-2 text-right font-medium">Billed before</th>
              <th className="px-2 py-2 text-right font-medium">This bill</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((t) => (
              <tr key={t.key} className={cn(skip.has(t.key) && "opacity-50")}>
                <td className="px-2 py-2 text-center"><Checkbox aria-label={`Claim ${t.label} on ${t.description}`} checked={!skip.has(t.key)} onCheckedChange={(c) => toggle(t.key, c === true)} /></td>
                <td className="px-2 py-2">
                  <div className="font-medium">{t.label} {t.pct}% {t.scope === "TOTAL" ? "· on total" : `· ${t.lineNo}. ${t.description}`}</div>
                  <div className="text-xs text-muted-foreground">{t.scope === "TOTAL" ? t.description : "Per item"} · GST {Number(t.gstRate)}% · {t.reason}</div>
                </td>
                <td className="px-2 py-2 text-right tabular-nums">{formatINR(t.base)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatINR(t.full)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatINR(t.claimed)}</td>
                <td className="px-2 py-2 text-right font-medium tabular-nums">{formatINR(t.claimable)}</td>
              </tr>
            ))}
            {waiting.map((t) => (
              <tr key={t.key} className="text-muted-foreground">
                <td />
                <td className="px-2 py-2">
                  <div>{t.label} {t.pct}% {t.scope === "TOTAL" ? "· on total" : `· ${t.lineNo}. ${t.description}`}</div>
                  <div className="text-xs">Not due yet · {t.reason}</div>
                </td>
                <td className="px-2 py-2 text-right tabular-nums">{formatINR(t.base)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatINR(t.full)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatINR(t.claimed)}</td>
                <td className="px-2 py-2 text-right tabular-nums">—</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
