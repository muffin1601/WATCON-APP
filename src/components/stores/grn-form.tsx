"use client";

import { Camera, CheckCheck, CheckCircle2, CircleAlert, FileText, Loader2, MapPin, Paperclip, Save, Warehouse, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { checkFileLocally, uploadAttachmentFile } from "@/lib/upload-client";
import { cn } from "@/lib/utils";
import { evaluateProof, type ProofFile, type ProofSlotKey } from "@/modules/stores/proof-rules";
import { toast } from "sonner";
import { SingleSelect } from "@/components/forms/combobox";
import { Field, FormSection } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useUnsavedWarning } from "@/hooks/use-unsaved-warning";
import { callAction } from "@/lib/call-action";
import { formatQty } from "@/lib/format";
import { cmpQty, subQty } from "@/lib/money";
import { createGrnAction, grnActionAction, updateGrnAction } from "@/modules/stores/actions";

/** A proof file picked on this form; uploaded to the receipt once it has been saved. */
type Picked = { key: string; slot: ProofSlotKey; category: string; file: File; preview: string | null; state: "ready" | "uploading" | "done" | "failed"; progress: number; error?: string };

export type ReceiptSourceView = {
  kind: "po" | "challan";
  id: string;
  number: string;
  party: string;
  location: string;
  locationId?: string | null;
  /** PO receipts: the PO's delivery location first, then active warehouses. Empty = fixed destination. */
  locationOptions?: { id: string; name: string; kind: "site" | "warehouse" }[];
  project: { id: string; code: string; name: string } | null;
  lines: { sourceLineId: string; item: { name: string; code: string; unit: string }; image?: string | null; brand: string; ordered: string; alreadyAccepted: string; expected: string }[];
};

type LineState = { received: string; damaged: string; rejected: string; remarks: string };
export type GrnHeader = { receiptDate: string; supplierChallanNo: string; supplierInvoiceNo: string; vehicleNo: string; receivedByName: string; remarks: string; latitude: string; longitude: string };

const QTY_RE = /^\d{1,11}(\.\d{1,3})?$/;
const safe = (v: string) => (QTY_RE.test(v.trim()) ? v.trim() : "0");

function accepted(l: LineState) {
  return subQty(subQty(safe(l.received), safe(l.damaged)), safe(l.rejected));
}

/**
 * Mobile-first receipt form with the mandatory proof on the same screen. One client key per form mount makes
 * repeated taps / retries idempotent. "Confirm receipt" = save (draft) → upload the picked files to it → confirm
 * (the server re-checks the proof inside the posting transaction). A failed upload keeps the saved draft and the
 * files already uploaded, so pressing the button again only sends what is missing.
 */
export function GrnForm({ source, header, lines: initialLines, grnId, version, locationId: initialLocationId, existingProof = [], maxUploadMb = 20 }: { source: ReceiptSourceView; header: GrnHeader; lines?: Record<string, LineState>; grnId?: string; version?: number; locationId?: string | null; existingProof?: ProofFile[]; maxUploadMb?: number }) {
  const router = useRouter();
  const [clientKey] = useState(() => crypto.randomUUID());
  const [saved, setSaved] = useState<{ id: string; version: number } | null>(grnId ? { id: grnId, version: version! } : null);
  const [picked, setPicked] = useState<Picked[]>([]);
  useEffect(() => () => picked.forEach((p) => p.preview && URL.revokeObjectURL(p.preview)), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [h, setH] = useState<GrnHeader>(header);
  const [lines, setLines] = useState<Record<string, LineState>>(() => initialLines ?? Object.fromEntries(source.lines.map((l) => [l.sourceLineId, { received: cmpQty(l.expected, "0") > 0 ? l.expected : "0", damaged: "0", rejected: "0", remarks: "" }])));
  const [locationId, setLocationId] = useState<string | null>(initialLocationId ?? source.locationId ?? null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"draft" | "submit" | null>(null);
  const [locating, setLocating] = useState(false);
  const [dirty, setDirty] = useState(false);
  useUnsavedWarning(dirty && !busy);
  const challan = source.kind === "challan";
  const locOptions = source.locationOptions ?? [];
  const dest = locOptions.find((o) => o.id === locationId);
  const toWarehouse = !challan && dest?.kind === "warehouse" && locOptions[0]?.kind === "site";
  const setHead = (p: Partial<GrnHeader>) => {
    setDirty(true);
    setH((s) => ({ ...s, ...p }));
  };
  const setLine = (id: string, p: Partial<LineState>) => {
    setDirty(true);
    setLines((s) => ({ ...s, [id]: { ...s[id]!, ...p } }));
  };

  function captureLocation() {
    if (!navigator.geolocation) return toast.error("This device cannot share its location.");
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        setHead({ latitude: pos.coords.latitude.toFixed(6), longitude: pos.coords.longitude.toFixed(6) });
        toast.success("Location captured.");
      },
      () => {
        setLocating(false);
        toast.error("Location permission was denied. You can still save the receipt.");
      },
      { enableHighAccuracy: true, timeout: 15000 },
    );
  }

  // The proof this receipt needs right now (damage photos only once something is damaged / rejected), with the
  // files already attached (when editing) and the ones picked here — the same rules the server enforces.
  const proof = evaluateProof(
    { poId: challan ? null : source.id, challanId: challan ? source.id : null, lines: source.lines.map((l) => ({ damagedQty: safe(lines[l.sourceLineId]!.damaged), rejectedQty: challan ? "0" : safe(lines[l.sourceLineId]!.rejected) })) },
    [...existingProof, ...picked.filter((p) => p.state !== "failed").map((p) => ({ id: p.key, category: p.category, mimeType: p.file.type || (p.file.name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/jpeg"), fileName: p.file.name }))],
  );
  const patchPick = (key: string, p: Partial<Picked>) => setPicked((s) => s.map((x) => (x.key === key ? { ...x, ...p } : x)));

  function pick(slot: (typeof proof.required)[number], list: FileList | null) {
    if (!list?.length) return;
    setDirty(true);
    const next: Picked[] = Array.from(list).map((file) => {
      const problem = checkFileLocally(file, maxUploadMb * 1048576);
      const wrong = slot.imageOnly && !file.type.startsWith("image/");
      return { key: crypto.randomUUID(), slot: slot.key, category: slot.uploadCategory, file, preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : null, state: problem || wrong ? "failed" : "ready", progress: 0, error: problem ?? (wrong ? "Must be a photo." : undefined) };
    });
    setPicked((s) => [...s, ...next]);
  }

  /** Saves the receipt (create or update, always as draft), uploads the picked files, then confirms when asked. */
  async function save(confirm: boolean) {
    setBusy(confirm ? "submit" : "draft");
    setErrors({});
    const payload = {
      clientKey,
      poId: challan ? null : source.id,
      challanId: challan ? source.id : null,
      locationId: challan ? null : locationId,
      ...h,
      submit: false,
      lines: source.lines.map((l) => {
        const x = lines[l.sourceLineId]!;
        return { poLineId: challan ? null : l.sourceLineId, challanLineId: challan ? l.sourceLineId : null, receivedQty: x.received.trim() || "0", damagedQty: x.damaged.trim() || "0", rejectedQty: challan ? "0" : x.rejected.trim() || "0", remarks: x.remarks };
      }),
    };
    // 1. Save (the receipt must exist before files can be attached to it).
    let cur = saved;
    const res = cur ? await callAction(updateGrnAction, cur.id, cur.version, payload) : await callAction(createGrnAction, payload);
    if (!res.ok) {
      setBusy(null);
      setErrors(res.fieldErrors ?? {});
      toast.error(res.error);
      return;
    }
    cur = cur ? { id: cur.id, version: cur.version + 1 } : { id: (res.data as { id: string }).id, version: 1 };
    setSaved(cur);

    // 2. Upload what was picked and is not uploaded yet (direct to storage, with progress and retries).
    const todo = picked.filter((p) => p.state === "ready" || (p.state === "failed" && !p.error?.startsWith("Must") && !checkFileLocally(p.file, maxUploadMb * 1048576)));
    let failed = 0;
    await Promise.all(
      todo.map(async (p) => {
        patchPick(p.key, { state: "uploading", progress: 0, error: undefined });
        const up = await uploadAttachmentFile(p.file, { entityType: "grn", entityId: cur!.id, category: p.category, capturedAt: p.file.lastModified ? new Date(p.file.lastModified).toISOString() : null }, { onProgress: (progress) => patchPick(p.key, { progress }) });
        if (up.ok) patchPick(p.key, { state: "done", progress: 100 });
        else {
          failed++;
          patchPick(p.key, { state: "failed", error: up.error });
        }
      }),
    );
    if (failed) {
      setBusy(null);
      toast.error(`Receipt saved, but ${failed} file${failed === 1 ? "" : "s"} did not upload. Check the connection and press the button again — only the missing files are sent.`);
      return;
    }

    // 3. Confirm (posts the accepted quantity to stock) — or stop at the saved draft.
    if (confirm) {
      const done = await callAction(grnActionAction, cur.id, "submit", { version: cur.version });
      setBusy(null);
      if (!done.ok) {
        setErrors(done.fieldErrors ?? {});
        toast.error(`Receipt saved as a draft, but not confirmed: ${done.error}`);
        return;
      }
      setDirty(false);
      toast.success("Receipt confirmed — stock updated.");
      router.push(`/site-receipts/${cur.id}`);
      return;
    }
    setBusy(null);
    setDirty(false);
    toast.success(proof.complete ? "Receipt saved as a draft with its proof." : `Receipt saved as a draft. Still needed to confirm: ${proof.missing.join(", ")}.`);
    router.push(`/site-receipts/${cur.id}`);
  }

  const anyReceived = source.lines.some((l) => cmpQty(safe(lines[l.sourceLineId]!.received), "0") > 0);

  return (
    <form className="space-y-4 pb-28" noValidate onSubmit={(e) => e.preventDefault()}>
      <div className="rounded-xl border bg-card p-4 text-sm">
        <p className="text-xs text-muted-foreground">{challan ? "Receiving transfer challan — material photos and the signed challan are required to confirm the receipt" : "Receiving purchase order — material photos and the supplier's delivery challan are required to confirm the receipt"}</p>
        <p className="text-lg font-semibold">{source.number}</p>
        <p>
          From <span className="font-medium">{source.party}</span> → <span className="font-medium">{dest?.name ?? source.location}</span>
        </p>
        {source.project && (
          <p className="text-muted-foreground">
            Project {source.project.code} – {source.project.name}
          </p>
        )}
        {!challan && locOptions.length > 1 && (
          <div className="mt-3 border-t pt-3">
            <label htmlFor="grn-loc" className="mb-1 block text-xs font-medium text-muted-foreground">
              Receive into
            </label>
            <SingleSelect id="grn-loc" allowClear={false} options={locOptions.map((o) => ({ value: o.id, label: o.name, hint: o.kind === "site" ? "Site store" : "Warehouse" }))} value={locationId} onChange={(v) => { setDirty(true); setLocationId(v); }} invalid={!!errors.locationId} />
            {errors.locationId && <p className="mt-1 text-xs text-destructive">{errors.locationId}</p>}
            {toWarehouse && (
              <p className="mt-2 flex gap-2 text-xs text-muted-foreground">
                <Warehouse className="mt-0.5 size-3.5 shrink-0" />
                Goes into warehouse stock, not the site. It counts towards the project (and its running bills) only when you issue it to site on a challan.
              </p>
            )}
          </div>
        )}
      </div>

      <section aria-labelledby="grn-lines" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="grn-lines" className="text-base font-semibold">
            What arrived?
          </h2>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => source.lines.forEach((l) => setLine(l.sourceLineId, { received: l.expected, damaged: "0", rejected: "0" }))}>
              <CheckCheck /> Everything arrived OK
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => source.lines.forEach((l) => setLine(l.sourceLineId, { received: "0", damaged: "0", rejected: "0" }))}>
              Clear all
            </Button>
          </div>
        </div>
        <p className="text-sm text-muted-foreground">
          Enter what physically arrived. {challan ? "Damaged material goes to quarantine; anything short stays “in transit” until the store closes the challan." : `Only accepted quantity is added to ${toWarehouse ? "warehouse" : "site"} stock. Damaged or rejected material is recorded but not added.`}
        </p>
        {source.lines.map((l, i) => {
          const x = lines[l.sourceLineId]!;
          const acc = accepted(x);
          const bad = cmpQty(acc, "0") < 0;
          const short = cmpQty(l.expected, safe(x.received)) > 0 && cmpQty(safe(x.received), "0") > 0;
          const over = cmpQty(safe(x.received), l.expected) > 0;
          const err = (f: string) => errors[`lines.${i}.${f}`];
          return (
            <div key={l.sourceLineId} className="rounded-xl border bg-card p-3 sm:p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <p className="flex items-center gap-2 font-medium">
                  {l.image && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={l.image} alt="" className="size-9 rounded-md border bg-white object-contain" loading="lazy" />
                  )}
                  <span>{l.item.name} <span className="font-normal text-muted-foreground">· {l.brand}</span></span>
                </p>
              </div>
              <dl className="mt-2 grid grid-cols-3 gap-2 rounded-lg bg-muted/40 p-2 text-center text-xs">
                <div><dt className="text-muted-foreground">Ordered</dt><dd className="font-semibold tabular-nums">{formatQty(l.ordered)} {l.item.unit}</dd></div>
                <div><dt className="text-muted-foreground">Previously received</dt><dd className="font-semibold tabular-nums">{formatQty(l.alreadyAccepted)}</dd></div>
                <div><dt className="text-muted-foreground">Pending</dt><dd className="font-semibold tabular-nums text-foreground">{formatQty(l.expected)}</dd></div>
              </dl>
              <div className={`mt-3 grid gap-3 ${challan ? "grid-cols-2" : "grid-cols-3"}`}>
                <QtyBox id={`rcv-${i}`} label="Received today" unit={l.item.unit} value={x.received} onChange={(v) => setLine(l.sourceLineId, { received: v })} error={err("receivedQty")} />
                <QtyBox id={`dmg-${i}`} label={challan ? "Damaged" : "Damaged"} unit={l.item.unit} value={x.damaged} onChange={(v) => setLine(l.sourceLineId, { damaged: v })} error={err("damagedQty")} />
                {!challan && <QtyBox id={`rej-${i}`} label="Rejected" unit={l.item.unit} value={x.rejected} onChange={(v) => setLine(l.sourceLineId, { rejected: v })} error={err("rejectedQty")} />}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                <span className={bad ? "font-medium text-destructive" : "font-medium text-emerald-700 dark:text-emerald-400"}>
                  {bad ? "Damaged + rejected is more than received" : `Accepted into stock: ${formatQty(acc)} ${l.item.unit}`}
                </span>
                {short && <span className="text-amber-700 dark:text-amber-400">Short by {formatQty(subQty(l.expected, safe(x.received)))}</span>}
                {over && <span className="text-amber-700 dark:text-amber-400">More than expected — check it against the order before confirming.</span>}
              </div>
              <Input aria-label={`${l.item.name} remarks`} className="mt-2" placeholder="Remarks (optional), e.g. 2 bags torn" value={x.remarks} onChange={(e) => setLine(l.sourceLineId, { remarks: e.target.value })} />
            </div>
          );
        })}
      </section>

      <FormSection title="Delivery details" description="Copy these from the supplier's challan / vehicle.">
        <Field id="grn-date" label="Receipt date" required error={errors.receiptDate}>
          <Input id="grn-date" type="date" className="h-11" value={h.receiptDate} onChange={(e) => setHead({ receiptDate: e.target.value })} />
        </Field>
        {!challan && (
          <Field id="grn-dc" label="Supplier challan reference" error={errors.supplierChallanNo}>
            <Input id="grn-dc" className="h-11" value={h.supplierChallanNo} onChange={(e) => setHead({ supplierChallanNo: e.target.value })} />
          </Field>
        )}
        <Field id="grn-by" label="Receiver name" error={errors.receivedByName}>
          <Input id="grn-by" className="h-11" value={h.receivedByName} onChange={(e) => setHead({ receivedByName: e.target.value })} />
        </Field>
        <details className="group sm:col-span-2">
          <summary className="cursor-pointer text-sm text-primary">More details (vehicle, supplier invoice, site location)</summary>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
        {!challan && (
          <Field id="grn-inv" label="Supplier invoice no." help="If the invoice came with the material." error={errors.supplierInvoiceNo}>
            <Input id="grn-inv" className="h-11" value={h.supplierInvoiceNo} onChange={(e) => setHead({ supplierInvoiceNo: e.target.value })} />
          </Field>
        )}
        <Field id="grn-vehicle" label="Vehicle no." error={errors.vehicleNo}>
          <Input id="grn-vehicle" className="h-11 uppercase" autoCapitalize="characters" value={h.vehicleNo} onChange={(e) => setHead({ vehicleNo: e.target.value })} />
        </Field>
        <Field id="grn-gps" label="Site location (optional)" help="Proves the material was received at site.">
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" className="h-11" onClick={captureLocation} disabled={locating}>
              {locating ? <Loader2 className="animate-spin" /> : <MapPin />} {h.latitude ? "Update location" : "Capture location"}
            </Button>
            {h.latitude && (
              <span className="text-xs text-muted-foreground">
                {h.latitude}, {h.longitude}
              </span>
            )}
          </div>
        </Field>
          </div>
        </details>
        <Field id="grn-remarks" label="Remarks" className="sm:col-span-2" error={errors.remarks}>
          <Textarea id="grn-remarks" rows={2} value={h.remarks} onChange={(e) => setHead({ remarks: e.target.value })} />
        </Field>
      </FormSection>

      <section id="proof" aria-labelledby="proof-title" className="space-y-3 rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="proof-title" className="text-base font-semibold">Photos &amp; documents</h2>
          {proof.complete ? (
            <span className="inline-flex items-center gap-1 text-sm font-medium text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="size-4" /> All proof added</span>
          ) : (
            <span className="inline-flex items-center gap-1 text-sm font-medium text-amber-700 dark:text-amber-400"><CircleAlert className="size-4" /> {proof.missing.length} still needed</span>
          )}
        </div>
        <p className="text-sm text-muted-foreground">Required to confirm the receipt. Take photos with the phone camera or choose files (photo or PDF for the challan). They are uploaded when you save or confirm.</p>
        {errors.proof && <p className="text-sm text-destructive">{errors.proof}</p>}
        <div className="grid gap-3 md:grid-cols-2">
          {proof.required.map((s) => (
            <ProofSlotBox
              key={s.key}
              label={s.label}
              help={s.help}
              accept={s.accept}
              imageOnly={s.imageOnly}
              met={s.met}
              existing={existingProof.filter((f) => s.categories.includes(f.category) && (!s.imageOnly || f.mimeType.startsWith("image/"))).length}
              items={picked.filter((p) => p.slot === s.key)}
              disabled={!!busy}
              onPick={(list) => pick(s, list)}
              onRemove={(key) => setPicked((x) => x.filter((p) => p.key !== key))}
            />
          ))}
        </div>
      </section>

      <div className="fixed inset-x-0 bottom-0 z-20 flex gap-2 border-t bg-background/95 p-3 backdrop-blur sm:sticky sm:mx-0 sm:justify-end sm:rounded-xl sm:border">
        <Button type="button" variant="outline" className="h-11 flex-1 sm:flex-none" disabled={!!busy || !anyReceived} onClick={() => save(false)}>
          {busy === "draft" ? <Loader2 className="animate-spin" /> : <Save />} Save draft
        </Button>
        <Button type="button" className="h-11 flex-1 sm:flex-none" disabled={!!busy || !anyReceived || !proof.complete} onClick={() => save(true)} title={proof.complete ? "Saves the receipt with its photos and documents and adds the accepted quantity to stock." : `Still needed: ${proof.missing.join(", ")}`}>
          {busy === "submit" ? <Loader2 className="animate-spin" /> : <CheckCheck />} Confirm receipt
        </Button>
      </div>
    </form>
  );
}

/** One required proof item: camera / file buttons, the files picked here (preview, progress, remove) and any already attached. */
function ProofSlotBox({ label, help, accept, imageOnly, met, existing, items, disabled, onPick, onRemove }: { label: string; help: string; accept: string; imageOnly: boolean; met: boolean; existing: number; items: Picked[]; disabled: boolean; onPick: (l: FileList | null) => void; onRemove: (key: string) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const take = (l: FileList | null) => {
    onPick(l);
    if (fileRef.current) fileRef.current.value = "";
    if (camRef.current) camRef.current.value = "";
  };
  return (
    <div className={cn("space-y-2 rounded-lg border p-3", met ? "border-emerald-300 bg-emerald-50/40 dark:border-emerald-800 dark:bg-emerald-950/20" : "border-amber-300 bg-amber-50/40 dark:border-amber-800 dark:bg-amber-950/20")}>
      <div>
        <p className="text-sm font-medium">{label} <span className="text-destructive">*</span></p>
        <p className="text-xs text-muted-foreground">{help}</p>
        {existing > 0 && <p className="mt-1 text-xs text-emerald-700 dark:text-emerald-400">{existing} already attached</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => camRef.current?.click()}>
          <Camera /> Take photo
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => fileRef.current?.click()}>
          <Paperclip /> Choose {imageOnly ? "photos" : "file"}
        </Button>
        <input ref={camRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => take(e.target.files)} aria-label={`Take a photo: ${label}`} />
        <input ref={fileRef} type="file" accept={accept} multiple className="hidden" onChange={(e) => take(e.target.files)} aria-label={`Choose files: ${label}`} />
      </div>
      {items.length > 0 && (
        <ul className="space-y-1.5">
          {items.map((p) => (
            <li key={p.key} className="flex items-center gap-2 rounded-md border bg-background p-1.5 text-xs">
              {p.preview ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={p.preview} alt="" className="size-10 shrink-0 rounded object-cover" />
              ) : (
                <span className="flex size-10 shrink-0 items-center justify-center rounded bg-muted"><FileText className="size-4" /></span>
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{p.file.name}</p>
                <p className={cn("text-muted-foreground", p.state === "failed" && "text-destructive", p.state === "done" && "text-emerald-700 dark:text-emerald-400")}>
                  {p.state === "uploading" ? `Uploading ${p.progress}%` : p.state === "done" ? "Uploaded" : p.state === "failed" ? (p.error ?? "Upload failed") : `${(p.file.size / 1024).toFixed(0)} KB · uploads on save`}
                </p>
              </div>
              {p.state !== "done" && p.state !== "uploading" && (
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove ${p.file.name}`} disabled={disabled} onClick={() => onRemove(p.key)}>
                  <X />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function QtyBox({ id, label, unit, value, onChange, error }: { id: string; label: string; unit: string; value: string; onChange: (v: string) => void; error?: string }) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted-foreground">
        {label} <span className="font-normal">({unit})</span>
      </label>
      <Input id={id} inputMode="decimal" className="h-12 text-right text-lg tabular-nums" value={value} onFocus={(e) => e.target.select()} onChange={(e) => onChange(e.target.value)} aria-invalid={!!error} />
      {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
    </div>
  );
}
