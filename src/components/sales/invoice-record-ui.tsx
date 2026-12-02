"use client";

import { Ban, FileCheck2, Loader2, ReceiptIndianRupee } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { DocActions, type DocActionDef } from "@/components/commercial/doc-actions";
import { requestChangeDef, withRequestChange } from "@/components/commercial/request-change";
import { Field } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { addMoney, cmpMoney, formatINR, subMoney } from "@/lib/money";
import { cancelInvoiceRecordAction, linkLegacyInvoiceToRecordAction, recordCreditNoteAction } from "@/modules/sales/invoice-record-actions";

/** The one "Record invoice" entry point (accounts, sales order, running bill, register). */
export function RecordInvoiceButton({ soId, raBillId, projectId, basis, label = "Record invoice", variant = "outline" }: { soId?: string | null; raBillId?: string | null; projectId?: string | null; basis?: string; label?: string; variant?: "outline" | "default" }) {
  const qs = new URLSearchParams();
  if (soId) qs.set("soId", soId);
  if (raBillId) qs.set("raBillId", raBillId);
  if (projectId) qs.set("projectId", projectId);
  if (basis) qs.set("basis", basis);
  return (
    <Button asChild size="sm" variant={variant}>
      <Link href={`/invoice-records/new${qs.size ? `?${qs}` : ""}`}>
        <ReceiptIndianRupee /> {label}
      </Link>
    </Button>
  );
}

/** Cancel (Super Admin) / Request change on a recorded invoice. */
export function InvoiceRecordActions({ id, version, can }: { id: string; version: number; can: { cancel: boolean; requestChange: boolean } }) {
  const defs: DocActionDef[] = [];
  if (can.cancel) defs.push({ key: "cancel", label: "Cancel record", icon: Ban, variant: "ghost", confirm: { title: "Cancel this invoice record?", description: "Use this when it was recorded wrongly or cancelled in your accounting software. Running-bill amounts are freed and the number can be recorded again. Payments must be un-allocated first.", noteLabel: "Reason", noteRequired: true, destructive: true }, success: "Invoice record cancelled." });
  if (can.requestChange) defs.push(requestChangeDef());
  if (!defs.length) return null;
  return <DocActions actions={defs} run={withRequestChange("client_invoice", id, (_key, note) => callAction(cancelInvoiceRecordAction, id, version, note ?? ""))} />;
}

/** Legacy WATCON invoice → attach the verified invoice (number, date, invoice total, document). */
export function LinkInvoiceRecordDialog({ invoiceId, total, current }: { invoiceId: string; total: string; current: string | null }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [v, setV] = useState({ invoiceNumber: "", invoiceDate: "", recordTotal: total, note: "" });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const diff = /^\d{1,14}(\.\d{1,2})?$/.test(v.recordTotal) ? subMoney(v.recordTotal, total) : "0.00";
  async function save() {
    if (!file) return toast.error("Upload the invoice.");
    setBusy(true);
    const fd = new FormData();
    fd.set("file", file);
    const res = await callAction(linkLegacyInvoiceToRecordAction, invoiceId, v, fd);
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      return toast.error(res.error);
    }
    toast.success("Invoice reference verified and attached.");
    setOpen(false);
    router.refresh();
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          <FileCheck2 /> {current ? "Change invoice reference" : "Link invoice"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Link the verified invoice</DialogTitle>
          <DialogDescription>This legacy invoice was generated in WATCON. Record the matching invoice only after checking it. Nothing on this invoice, its payments or allocations changes.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id="lt-no" label="Invoice number" required error={errors.invoiceNumber}>
            <Input id="lt-no" value={v.invoiceNumber} onChange={(e) => setV({ ...v, invoiceNumber: e.target.value })} />
          </Field>
          <Field id="lt-date" label="Invoice date" required error={errors.invoiceDate}>
            <Input id="lt-date" type="date" value={v.invoiceDate} onChange={(e) => setV({ ...v, invoiceDate: e.target.value })} />
          </Field>
          <Field id="lt-total" label="Total on the invoice ₹" required error={errors.recordTotal}>
            <Input id="lt-total" inputMode="decimal" className="text-right" value={v.recordTotal} onChange={(e) => setV({ ...v, recordTotal: e.target.value })} />
          </Field>
          <Field id="lt-file" label="Invoice (PDF / image)" required error={errors.document}>
            <Input id="lt-file" type="file" accept="application/pdf,image/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </Field>
        </div>
        {cmpMoney(diff, "0") !== 0 && <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">differs from this invoice ({formatINR(total)}) by {formatINR(diff)}. Explain it below — neither record is changed.</p>}
        <Field id="lt-note" label="Note" error={errors.note}>
          <Textarea id="lt-note" rows={2} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} />
        </Field>
        <DialogFooter>
          <Button onClick={save} disabled={busy}>
            {busy && <Loader2 className="animate-spin" />} Save verification
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type CreditCtx = { invoices: { id: string; number: string; outstanding: string }[]; finalBill: { billId: string; billNumber: string; raNumber: number; required: string; recorded: string; remaining: string } | null };

/**
 * Record a credit note made in the accounting software. WATCON never creates one: the number, date, amounts and the
 * original document are entered as issued. It is set against one invoice record; for a final running bill's
 * shortage the credit already recorded is counted so the same shortage is never adjusted twice.
 */
export function RecordCreditNoteDialog({ ctx, presetInvoiceId, today, label = "Record credit note", variant = "outline" }: { ctx: CreditCtx; presetInvoiceId?: string | null; today: string; label?: string; variant?: "outline" | "default" }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [key] = useState(() => crypto.randomUUID());
  const [invoiceId, setInvoiceId] = useState<string>(presetInvoiceId ?? ctx.invoices[0]?.id ?? "");
  const [forShortage, setForShortage] = useState(!!ctx.finalBill && ctx.finalBill.remaining !== "0.00");
  const [v, setV] = useState({ creditNoteNumber: "", noteDate: today, taxable: "", taxAmount: "", reason: "" });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const inv = ctx.invoices.find((i) => i.id === invoiceId);
  const amt = (s: string) => (/^\d{1,14}(\.\d{1,2})?$/.test(s.trim()) ? s.trim() : "0");
  const total = addMoney(amt(v.taxable), amt(v.taxAmount));
  const fb = ctx.finalBill;
  async function save() {
    if (!file) return toast.error("Upload the original credit note.");
    setBusy(true);
    setErrors({});
    const fd = new FormData();
    fd.set("file", file);
    const res = await callAction(recordCreditNoteAction, { invoiceId, raBillId: forShortage && fb ? fb.billId : null, ...v, idempotencyKey: key }, fd);
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      return toast.error(res.error);
    }
    toast.success("Credit note recorded. The invoice's outstanding balance is updated.");
    setOpen(false);
    router.refresh();
  }
  if (!ctx.invoices.length) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant={variant}>
          <FileCheck2 /> {label}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Record credit note</DialogTitle>
          <DialogDescription>Make the credit note in your accounting software first, then enter it exactly as issued. WATCON does not create credit notes.</DialogDescription>
        </DialogHeader>
        {fb && cmpMoney(fb.required, "0") > 0 && (
          <label className="flex items-start gap-2 rounded-md border bg-muted/40 p-3 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={forShortage} onChange={(e) => setForShortage(e.target.checked)} />
            <span>
              For the shortage / return on final bill RA-{fb.raNumber}: required {formatINR(fb.required)}, already recorded {formatINR(fb.recorded)}, <strong>still required {formatINR(fb.remaining)}</strong>.
            </span>
          </label>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id="cn-inv" label="Related invoice" required error={errors.invoiceId} className="sm:col-span-2">
            <select id="cn-inv" className="h-9 w-full rounded-md border bg-card px-2 text-sm" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)}>
              {ctx.invoices.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.number} · outstanding {formatINR(i.outstanding)}
                </option>
              ))}
            </select>
          </Field>
          <Field id="cn-no" label="Credit note number" required error={errors.creditNoteNumber}>
            <Input id="cn-no" value={v.creditNoteNumber} onChange={(e) => setV({ ...v, creditNoteNumber: e.target.value })} autoComplete="off" />
          </Field>
          <Field id="cn-date" label="Credit note date" required error={errors.noteDate}>
            <Input id="cn-date" type="date" value={v.noteDate} onChange={(e) => setV({ ...v, noteDate: e.target.value })} />
          </Field>
          <Field id="cn-taxable" label="Taxable amount ₹" required error={errors.taxable}>
            <Input id="cn-taxable" inputMode="decimal" className="text-right" value={v.taxable} onChange={(e) => setV({ ...v, taxable: e.target.value })} />
          </Field>
          <Field id="cn-tax" label="GST amount ₹" error={errors.taxAmount}>
            <Input id="cn-tax" inputMode="decimal" className="text-right" value={v.taxAmount} onChange={(e) => setV({ ...v, taxAmount: e.target.value })} />
          </Field>
          <Field id="cn-file" label="Original credit note (PDF / image)" required error={errors.document} className="sm:col-span-2">
            <Input id="cn-file" type="file" accept="application/pdf,image/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </Field>
          <Field id="cn-reason" label="Reason / remarks" error={errors.reason} className="sm:col-span-2">
            <Textarea id="cn-reason" rows={2} value={v.reason} onChange={(e) => setV({ ...v, reason: e.target.value })} />
          </Field>
        </div>
        <p className="text-sm text-muted-foreground">
          Total credit {formatINR(total)}
          {inv ? ` · outstanding on ${inv.number} becomes ${formatINR(cmpMoney(subMoney(inv.outstanding, total), "0") > 0 ? subMoney(inv.outstanding, total) : "0.00")}` : ""}
        </p>
        <DialogFooter>
          <Button onClick={save} disabled={busy}>
            {busy && <Loader2 className="animate-spin" />} Save credit note
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
