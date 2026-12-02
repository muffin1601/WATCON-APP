"use client";

import { AlertTriangle, CheckCircle2, FileUp, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { SingleSelect } from "@/components/forms/combobox";
import { Field, FormSection } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useUnsavedWarning } from "@/hooks/use-unsaved-warning";
import { callAction } from "@/lib/call-action";
import { addMoney, cmpMoney, formatINR, subMoney } from "@/lib/money";
import { cn, newId } from "@/lib/utils";
import { recordInvoiceRecordAction } from "@/modules/sales/invoice-record-actions";

type Order = { id: string; number: string; total: string; project: { id: string; code: string; name: string }; client: string };
type Ra = { id: string; number: string; raNumber: number; status: string; billDate: string; isFinal: boolean; value: string; invoiced: string; remaining: string; legacyInvoice: string | null };
type Milestone = { id: string; label: string; trigger: string; amount: string; invoiced: string; remaining: string };
export type InvoiceRecordPrefillOrder = { id: string; number: string; project: { id: string; code: string; name: string }; client: string; clientState: string | null; paymentTermsDays: number | null; total: string; invoiced: string; remaining: string; advanceHeld: string; runningBills: Ra[]; milestones: Milestone[] };

const isAmt = (s: string) => /^\d{1,14}(\.\d{1,2})?$/.test(s.trim());
const isSigned = (s: string) => /^-?\d{1,14}(\.\d{1,2})?$/.test(s.trim());
const m = (s: string) => (isSigned(s || "0") ? s || "0" : "0");

/** Indian financial year of a YYYY-MM-DD date (same rule as the server). */
function fyOf(d: string) {
  const [y, mo] = d.split("-").map(Number);
  if (!y || !mo) return "";
  const s = mo >= 4 ? y : y - 1;
  return `${s}-${String((s + 1) % 100).padStart(2, "0")}`;
}

/**
 * Record invoice. WATCON never creates the invoice — the user copies the actual invoice (number, date,
 * amounts) and uploads the original. Running bills / milestone it covers are linked; any difference is shown and
 * must be explained (never adjusted).
 */
export function InvoiceRecordForm({ orders, order, today, preRaBillId, preBasis, canReconcile, basePath }: { orders: Order[]; order: InvoiceRecordPrefillOrder | null; today: string; preRaBillId: string | null; preBasis: string | null; canReconcile: boolean; basePath: string }) {
  const router = useRouter();
  const [key] = useState(() => newId());
  const openRas = order?.runningBills.filter((r) => cmpMoney(r.remaining, "0") > 0) ?? [];
  const [basis, setBasis] = useState<"RUNNING_BILL" | "ADVANCE" | "MILESTONE" | "OTHER">(() => {
    if (preBasis === "ADVANCE" || preBasis === "MILESTONE" || preBasis === "OTHER") return preBasis;
    return openRas.length || !order?.milestones.length ? "RUNNING_BILL" : "ADVANCE";
  });
  const [ra, setRa] = useState<Record<string, string>>(() => {
    const pre = openRas.find((r) => r.id === preRaBillId);
    return pre ? { [pre.id]: pre.remaining } : {};
  });
  const [milestoneId, setMilestoneId] = useState<string | null>(null);
  const [v, setV] = useState({ invoiceNumber: "", invoiceDate: today, dueDate: "", taxable: "", cgst: "", sgst: "", igst: "", otherAdjustments: "", total: "", remarks: "", reconciliationNote: "" });
  const [applyAdvance, setApplyAdvance] = useState(true);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  useUnsavedWarning(dirty && !busy);
  const set = (p: Partial<typeof v>) => {
    setDirty(true);
    setV((s) => ({ ...s, ...p }));
  };

  const gross = addMoney(m(v.taxable), m(v.cgst), m(v.sgst), m(v.igst));
  const computedTotal = addMoney(gross, m(v.otherAdjustments));
  const totalOk = isAmt(v.total) && cmpMoney(computedTotal, v.total) === 0;
  const allocated = addMoney("0", ...Object.values(ra).map((x) => (isAmt(x || "0") ? x || "0" : "0")));
  const discrepancy = basis === "RUNNING_BILL" ? subMoney(gross, allocated) : basis === "OTHER" ? gross : "0.00";
  const hasDiff = cmpMoney(discrepancy, "0") !== 0 && cmpMoney(gross, "0") > 0;
  const milestone = order?.milestones.find((x) => x.id === milestoneId) ?? null;
  const advanceMilestones = order?.milestones.filter((x) => basis !== "ADVANCE" || ["ADVANCE", "ON_ORDER"].includes(x.trigger)) ?? [];
  const fy = fyOf(v.invoiceDate);
  const overContract = order && isAmt(v.total) && cmpMoney(v.total, order.remaining) > 0;

  const pickOrder = (id: string | null) => {
    const qs = new URLSearchParams();
    if (id) qs.set("soId", id);
    router.replace(`${basePath}${qs.size ? `?${qs}` : ""}`);
  };
  /** Fills the running-bill amounts from the invoice's taxable + tax, oldest bill first. */
  const autoFill = () => {
    let left = gross;
    const next: Record<string, string> = {};
    for (const r of openRas) {
      if (cmpMoney(left, "0") <= 0) break;
      const take = cmpMoney(left, r.remaining) >= 0 ? r.remaining : left;
      next[r.id] = take;
      left = subMoney(left, take);
    }
    setDirty(true);
    setRa(next);
  };

  const ready = useMemo(() => {
    const issues: string[] = [];
    if (!order) issues.push("Choose the sales order.");
    if (!v.invoiceNumber.trim()) issues.push("Enter the invoice number.");
    if (!totalOk) issues.push("Amounts must add up to the total.");
    if (basis === "RUNNING_BILL" && !Object.keys(ra).length) issues.push("Choose the running bill(s).");
    if ((basis === "ADVANCE" || basis === "MILESTONE") && !milestoneId) issues.push("Choose the payment milestone.");
    if (hasDiff && !v.reconciliationNote.trim()) issues.push("Explain the difference.");
    if (!file) issues.push("Upload the original invoice.");
    return issues;
  }, [order, v.invoiceNumber, v.reconciliationNote, totalOk, basis, ra, milestoneId, hasDiff, file]);

  async function submit() {
    if (!order) return;
    if (ready.length) return toast.error(ready[0]!);
    setBusy(true);
    setErrors({});
    const fd = new FormData();
    fd.set("file", file!);
    const res = await callAction(
      recordInvoiceRecordAction,
      {
        soId: order.id,
        basis,
        milestoneId: basis === "ADVANCE" || basis === "MILESTONE" ? milestoneId : null,
        raAllocations: basis === "RUNNING_BILL" ? Object.entries(ra).filter(([, a]) => a && cmpMoney(a, "0") > 0).map(([raBillId, amount]) => ({ raBillId, amount })) : [],
        ...v,
        financialYear: fy,
        dueDate: v.dueDate || null,
        applyAdvance,
        idempotencyKey: key,
      },
      fd,
    );
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      toast.error(res.error);
      return;
    }
    setDirty(false);
    toast.success(cmpMoney(res.data.advanceApplied, "0") > 0 ? `Invoice ${res.data.number} recorded. ${formatINR(res.data.advanceApplied)} of the client's advance was set against it.` : `Invoice ${res.data.number} recorded.`);
    router.push(`/invoice-records/${res.data.id}`);
  }

  return (
    <div className="space-y-4">
      <FormSection title="1. Sales order" description="Invoice records are recorded against a confirmed sales order. The project and client come from it.">
        <Field id="ti-so" label="Confirmed sales order" required error={errors.soId}>
          <SingleSelect id="ti-so" options={orders.map((o) => ({ value: o.id, label: `${o.number} · ${o.project.code} · ${o.client}` }))} value={order?.id ?? null} onChange={pickOrder} placeholder="Select sales order" />
        </Field>
        {order && (
          <dl className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/30 p-3 text-sm sm:grid-cols-4">
            <div><dt className="text-xs text-muted-foreground">Project</dt><dd className="font-medium">{order.project.code}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Client</dt><dd className="font-medium">{order.client}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Order value / invoiced</dt><dd className="tabular-nums">{formatINR(order.total)} / {formatINR(order.invoiced)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Can still be invoiced</dt><dd className="font-semibold tabular-nums">{formatINR(order.remaining)}</dd></div>
          </dl>
        )}
      </FormSection>

      {order && (
        <>
          <FormSection title="2. What does it charge for?" description="Advance and milestone invoices follow the order's payment schedule and may be recorded before delivery.">
            <div role="radiogroup" aria-label="Invoice basis" className="flex flex-wrap gap-2">
              {(
                [
                  ["RUNNING_BILL", "Running bill(s)"],
                  ["ADVANCE", "Advance"],
                  ["MILESTONE", "Payment milestone"],
                  ["OTHER", "Other"],
                ] as const
              ).map(([k, l]) => (
                <label key={k} className={cn("flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm", basis === k && "border-primary bg-primary/5 font-medium")}>
                  <input type="radio" name="basis" className="accent-primary" checked={basis === k} onChange={() => { setDirty(true); setBasis(k); setMilestoneId(null); }} /> {l}
                </label>
              ))}
            </div>
            {basis === "RUNNING_BILL" && (
              <div className="space-y-2">
                {order.runningBills.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No running bill has been submitted on {order.number} yet.</p>
                ) : (
                  <>
                    <div className="flex items-center justify-between">
                      <p className="text-xs text-muted-foreground">Tick each bill the invoice covers and how much of it (incl. GST). A part of a bill may be invoiced now and the rest later.</p>
                      <Button type="button" size="sm" variant="outline" onClick={autoFill} disabled={cmpMoney(gross, "0") <= 0}>Fill from amounts</Button>
                    </div>
                    <ul className="divide-y rounded-lg border">
                      {order.runningBills.map((r) => {
                        const open = cmpMoney(r.remaining, "0") > 0;
                        const checked = ra[r.id] !== undefined;
                        return (
                          <li key={r.id} className={cn("flex flex-wrap items-center gap-3 px-3 py-2 text-sm", !open && "opacity-60")}>
                            <input
                              type="checkbox"
                              aria-label={`Include ${r.number}`}
                              className="size-4 accent-primary"
                              disabled={!open}
                              checked={checked}
                              onChange={(e) => {
                                setDirty(true);
                                setRa((s) => {
                                  const n = { ...s };
                                  if (e.target.checked) n[r.id] = r.remaining;
                                  else delete n[r.id];
                                  return n;
                                });
                              }}
                            />
                            <div className="min-w-0 flex-1">
                              <Link href={`/running-bills/${r.id}`} className="font-medium hover:underline" target="_blank">RA-{r.raNumber} · {r.number}</Link>
                              {r.isFinal && <span className="ml-1 text-xs text-muted-foreground">(final)</span>}
                              <div className="text-xs text-muted-foreground">Value {formatINR(r.value)} · invoiced {formatINR(r.invoiced)} · {r.legacyInvoice ? `legacy invoice ${r.legacyInvoice}` : `open ${formatINR(r.remaining)}`}</div>
                            </div>
                            {checked && (
                              <Input aria-label={`Amount for ${r.number}`} inputMode="decimal" className="w-36 text-right" value={ra[r.id]} onChange={(e) => { setDirty(true); setRa((s) => ({ ...s, [r.id]: e.target.value })); }} aria-invalid={!!errors[`raAllocations`]} />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    {errors.raAllocations && <p className="text-xs text-destructive">{errors.raAllocations}</p>}
                  </>
                )}
              </div>
            )}
            {(basis === "ADVANCE" || basis === "MILESTONE") && (
              <Field id="ti-ms" label="Payment milestone" required error={errors.milestoneId} help={order.milestones.length ? undefined : "This order has no payment schedule — add milestones on the sales order first."}>
                <SingleSelect id="ti-ms" options={advanceMilestones.map((x) => ({ value: x.id, label: `${x.label} · ${formatINR(x.amount)} · open ${formatINR(x.remaining)}` }))} value={milestoneId} onChange={(x) => { setDirty(true); setMilestoneId(x); }} placeholder="Select milestone" />
              </Field>
            )}
            {basis === "OTHER" && <p className="text-sm text-muted-foreground">Not linked to a running bill or milestone (e.g. an extra item billed in your accounting software). It needs a reconciliation note.</p>}
          </FormSection>

          <FormSection title="3. Invoice details" description="Copy every figure exactly as printed on the invoice. WATCON never changes them.">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field id="ti-no" label="Invoice number" required error={errors.invoiceNumber}>
                <Input id="ti-no" value={v.invoiceNumber} onChange={(e) => set({ invoiceNumber: e.target.value })} placeholder="e.g. WAT/245/26-27" autoComplete="off" />
              </Field>
              <Field id="ti-date" label="Invoice date" required error={errors.invoiceDate} help={fy ? `Financial year ${fy}` : undefined}>
                <Input id="ti-date" type="date" value={v.invoiceDate} onChange={(e) => set({ invoiceDate: e.target.value })} />
              </Field>
              <Field id="ti-due" label="Payment due date" error={errors.dueDate} help={order.paymentTermsDays !== null ? `Blank = invoice date + ${order.paymentTermsDays} days` : undefined}>
                <Input id="ti-due" type="date" value={v.dueDate} onChange={(e) => set({ dueDate: e.target.value })} />
              </Field>
              <Field id="ti-taxable" label="Taxable amount ₹" required error={errors.taxable}>
                <Input id="ti-taxable" inputMode="decimal" className="text-right" value={v.taxable} onChange={(e) => set({ taxable: e.target.value })} />
              </Field>
              <Field id="ti-cgst" label="CGST ₹" error={errors.cgst}>
                <Input id="ti-cgst" inputMode="decimal" className="text-right" value={v.cgst} onChange={(e) => set({ cgst: e.target.value })} />
              </Field>
              <Field id="ti-sgst" label="SGST ₹" error={errors.sgst}>
                <Input id="ti-sgst" inputMode="decimal" className="text-right" value={v.sgst} onChange={(e) => set({ sgst: e.target.value })} />
              </Field>
              <Field id="ti-igst" label="IGST ₹" error={errors.igst}>
                <Input id="ti-igst" inputMode="decimal" className="text-right" value={v.igst} onChange={(e) => set({ igst: e.target.value })} />
              </Field>
              <Field id="ti-adj" label="Other adjustments ₹" error={errors.otherAdjustments} help="Round off, TCS, advance adjusted … (use − to deduct)">
                <Input id="ti-adj" inputMode="decimal" className="text-right" value={v.otherAdjustments} onChange={(e) => set({ otherAdjustments: e.target.value })} />
              </Field>
              <Field id="ti-total" label="Total invoice amount ₹" required error={errors.total}>
                <Input id="ti-total" inputMode="decimal" className="text-right text-base font-semibold" value={v.total} onChange={(e) => set({ total: e.target.value })} aria-invalid={!!v.total && !totalOk} />
              </Field>
            </div>
            {v.total && (
              <p className={cn("flex items-center gap-1.5 text-sm", totalOk ? "text-emerald-700 dark:text-emerald-400" : "text-rose-700")}>
                {totalOk ? <CheckCircle2 className="size-4" /> : <AlertTriangle className="size-4" />}
                {totalOk ? "Amounts add up to the total." : `Taxable + taxes + adjustments = ${formatINR(computedTotal)}, not ${isAmt(v.total) ? formatINR(v.total) : v.total}.`}
              </p>
            )}
            {overContract && <p className="text-sm text-rose-700">More than the {formatINR(order.remaining)} still invoiceable on {order.number}. It will be refused — check for a duplicate charge or an advance to adjust.</p>}
            {milestone && isAmt(v.total) && cmpMoney(v.total, milestone.remaining) > 0 && <p className="text-sm text-rose-700">More than the {formatINR(milestone.remaining)} still open on “{milestone.label}”.</p>}
          </FormSection>

          {hasDiff && (
            <section className="rounded-xl border border-amber-300 bg-amber-50 p-5 dark:bg-amber-950/30">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-amber-900 dark:text-amber-200"><AlertTriangle className="size-4" /> Difference to reconcile: {formatINR(discrepancy)}</h2>
              <p className="mt-1 text-xs text-amber-900/80 dark:text-amber-200/80">
                {basis === "OTHER" ? "This invoice is not linked to a running bill or milestone." : `Taxable + tax on the invoice is ${formatINR(gross)}; the running-bill amounts ticked are ${formatINR(allocated)}.`} The invoice amounts are recorded as they are. Explain the difference{canReconcile ? "" : " — only a user allowed to reconcile invoices can save this"}.
              </p>
              <Textarea aria-label="Reconciliation note" className="mt-3 bg-card" rows={2} value={v.reconciliationNote} onChange={(e) => set({ reconciliationNote: e.target.value })} placeholder="e.g. Invoice rounds RA-2 to the nearest rupee; RA-3 balance will be invoiced next month" />
              {errors.reconciliationNote && <p className="mt-1 text-xs text-destructive">{errors.reconciliationNote}</p>}
            </section>
          )}

          <FormSection title="4. Original document" description="Upload the invoice PDF exported from your accounting software, or a clear photo of the signed copy. Required.">
            <Field id="ti-file" label="Invoice (PDF or image)" required error={errors.document}>
              <Input id="ti-file" type="file" accept="application/pdf,image/*" onChange={(e) => { setDirty(true); setFile(e.target.files?.[0] ?? null); }} />
            </Field>
            {file && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><FileUp className="size-3.5" /> {file.name} · {(file.size / 1024).toFixed(0)} KB</p>}
            <Field id="ti-remarks" label="Remarks" error={errors.remarks}>
              <Textarea id="ti-remarks" rows={2} value={v.remarks} onChange={(e) => set({ remarks: e.target.value })} />
            </Field>
            {cmpMoney(order.advanceHeld, "0") > 0 && (
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={applyAdvance} onChange={(e) => setApplyAdvance(e.target.checked)} />
                <span>
                  Set the client&apos;s advance against this invoice now ({formatINR(order.advanceHeld)} held). <span className="text-muted-foreground">This is not new money — it only moves the advance onto the invoice.</span>
                </span>
              </label>
            )}
          </FormSection>

          <div className="flex flex-wrap items-center justify-end gap-3">
            {ready.length > 0 && <p className="text-xs text-muted-foreground">To save: {ready.join(" ")}</p>}
            <Button onClick={submit} disabled={busy || ready.length > 0}>
              {busy && <Loader2 className="animate-spin" />} Record invoice
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
