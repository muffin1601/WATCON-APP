"use client";

import { ClipboardPaste, FileUp, Plus, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { TotalsPanel, safeAmounts, safeTotals, type EditableLine, type ItemBrandOpt } from "@/components/commercial/lines-editor";
import { SingleSelect } from "@/components/forms/combobox";
import { Field, FormSection } from "@/components/forms/field";
import { QuickAddItemDialog } from "@/components/inventory/quick-add-item";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useUnsavedWarning } from "@/hooks/use-unsaved-warning";
import { callAction } from "@/lib/call-action";
import { formatQty } from "@/lib/format";
import { addMoney, formatINR, subMoney, taxModeFor } from "@/lib/money";
import { checkFileLocally, uploadAttachmentFile } from "@/lib/upload-client";
import { cn, newId } from "@/lib/utils";
import { MilestoneBuilder } from "@/components/commercial/milestone-builder";
import { Checkbox } from "@/components/ui/checkbox";
import type { MilestoneInput } from "@/modules/commercial/payment-terms";
import { createSalesOrderAction, requestSoAmendmentAction, updateSalesOrderAction } from "@/modules/sales/actions";
import { orderInstallAmount } from "@/modules/sales/sales-order.shared";
import type { ClientOpt, ProjectOpt } from "./cpo-form";
import { FormDialog } from "@/components/shared/dialogs";
import { PASTE_COLUMNS, parseSoPaste } from "./so-paste";

export type SoLineKind = "MATERIAL" | "SERVICE" | "INSTALLATION";
export type InstallBasis = "PERCENT" | "PER_UNIT";
/** Installation charge entered on a material line; saved as its own INSTALLATION line right after it. */
export type SoInstall = { key: string; id?: string | null; basis: InstallBasis; value: string };
export type SoLine = EditableLine & { clientPoLineId?: string | null; floor?: string; kind?: SoLineKind | null; part?: string | null; install?: SoInstall | null; installBasis?: InstallBasis | "ORDER_PERCENT" | null; installValue?: string | null };
/** One installation charge for the whole order: pct % of all other lines after discount (e.g. "@12%"). */
export type OrderInstall = { id?: string | null; description: string; pct: string; gstRate: string; hsnSac: string };
export const ORDER_INSTALL_LABEL = "Drawings, Installation, Testing & Commissioning";
/** Only two choices in the form; older INSTALLATION lines show (and save) as they are under "Service / Installation". */
const KIND_CHOICES: { value: "MATERIAL" | "SERVICE"; label: string }[] = [
  { value: "MATERIAL", label: "Material / Supply" },
  { value: "SERVICE", label: "Service / Installation" },
];
/** Material lines (with an item – brand) drive material planning; services / installation never do. */
const kindOf = (l: SoLine): SoLineKind => l.kind ?? (l.itemBrandId ? "MATERIAL" : "SERVICE");

/** Installation rate per unit: % of the material's net rate (after discount), or ₹ per unit as given. */
export function installRate(l: SoLine): string | null {
  const i = l.install;
  const v = Number(i?.value);
  if (!i || !i.value || !Number.isFinite(v) || v <= 0) return null;
  if (i.basis === "PER_UNIT") return String(v);
  const net = Number(l.rate || 0) * (1 - Number(l.discountPct || 0) / 100);
  const r = Math.round(((net * v) / 100) * 10000) / 10000;
  return r > 0 ? r.toFixed(4).replace(/\.?0+$/, "") : null;
}

/** Order-level installation amount for the preview (the server recalculates it on save). */
function orderInstallPreview(lines: SoLine[], pct: string): string | null {
  try {
    return Number(pct) > 0 ? orderInstallAmount(lines.map((l) => ({ quantity: l.quantity, rate: l.rate, discountPct: l.discountPct, installBasis: l.installBasis })), pct) : null;
  } catch {
    return null;
  }
}

/**
 * Form lines → saved lines: each material line with an installation charge is followed by its INSTALLATION line;
 * the order-level installation charge (if any) is the last line.
 */
export function expandLines(lines: SoLine[], orderInstall?: OrderInstall | null) {
  const out: SoLine[] = [];
  const src: { i: number; install: boolean }[] = [];
  lines.forEach((l, i) => {
    out.push(l);
    src.push({ i, install: false });
    const rate = kindOf(l) === "MATERIAL" ? installRate(l) : null;
    if (l.install && rate) {
      out.push({ key: l.install.key, id: l.install.id ?? null, kind: "INSTALLATION", itemBrandId: null, description: `Installation – ${l.description || "material"}`, part: l.part, unit: l.unit, quantity: l.quantity, rate, discountPct: "0", gstRate: l.gstRate, installBasis: l.install.basis, installValue: String(Number(l.install.value)) });
      src.push({ i, install: true });
    }
  });
  const oiRate = orderInstall ? orderInstallPreview(out, orderInstall.pct) : null;
  if (orderInstall && oiRate) {
    out.push({ key: orderInstall.id ?? "order-install", id: orderInstall.id ?? null, kind: "INSTALLATION", itemBrandId: null, description: orderInstall.description || `${ORDER_INSTALL_LABEL} @${Number(orderInstall.pct)}%`, hsnSac: orderInstall.hsnSac, unit: "Job", quantity: "1", rate: oiRate, discountPct: "0", gstRate: orderInstall.gstRate || "18", installBasis: "ORDER_PERCENT", installValue: String(Number(orderInstall.pct)) });
    src.push({ i: -1, install: true });
  }
  return { lines: out, src };
}
export type CpoOpt = { id: string; label: string; hint: string; projectId: string; partyId: string };

export type SoFormValues = {
  projectId: string | null;
  partyId: string | null;
  clientPoId: string | null;
  orderDate: string;
  deliveryDate: string;
  deliveryAddress: string;
  deliverySchedule: string;
  billingSchedule: string;
  paymentTerms: string;
  notes: string;
  lines: SoLine[];
  /** One installation charge on the whole order (% of the total after discount). */
  orderInstall?: OrderInstall | null;
  /** Payment schedule (create only; edit it later from the order's billing panel). */
  milestones?: MilestoneInput[];
};

const GST = ["0", "0.25", "3", "5", "12", "18", "28"];
const blank = (): SoLine => ({ key: newId(), kind: "MATERIAL", itemBrandId: null, description: "", unit: "", quantity: "", rate: "", discountPct: "0", gstRate: "18" });
const n = (s: string | undefined | null) => (s === undefined || s === null || s === "" ? "" : String(Number(s)));

/**
 * Sales-order editor. mode "create" / "edit" for drafts; mode "amend" edits a copy of an approved
 * order and submits it as an amendment request (with a required reason and a change preview).
 */
export function SoForm({ mode, initial, soId, version, projects, clients, clientPos, options, companyStateCode, lockProject, original }: { mode: "create" | "edit" | "amend"; initial: SoFormValues; soId?: string; version?: number; projects: ProjectOpt[]; clients: ClientOpt[]; clientPos: CpoOpt[]; options: ItemBrandOpt[]; companyStateCode: string | null; lockProject?: boolean; original?: SoLine[] }) {
  const router = useRouter();
  const [v, setV] = useState<SoFormValues>({ ...initial, lines: initial.lines.length ? initial.lines : [blank()] });
  const [reason, setReason] = useState("");
  const [useSchedule, setUseSchedule] = useState((initial.milestones?.length ?? 0) > 0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [poFile, setPoFile] = useState<File | null>(null);
  const [poProgress, setPoProgress] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  useUnsavedWarning(dirty && !busy);
  const set = (p: Partial<SoFormValues>) => {
    setDirty(true);
    setV((s) => ({ ...s, ...p }));
  };
  const setLine = (i: number, p: Partial<SoLine>) => set({ lines: v.lines.map((l, j) => (j === i ? { ...l, ...p } : l)) });
  const client = clients.find((c) => c.id === v.partyId);
  const taxMode = taxModeFor(companyStateCode, client?.stateCode);
  const expanded = useMemo(() => expandLines(v.lines, v.orderInstall), [v.lines, v.orderInstall]);
  const parts = useMemo(() => [...new Set(v.lines.map((l) => (l.part ?? "").trim()).filter(Boolean))], [v.lines]);
  const sameDisc = v.lines.every((l) => Number(l.discountPct || 0) === Number(v.lines[0]?.discountPct || 0)) ? String(Number(v.lines[0]?.discountPct || 0) || "") : "";
  const [discAll, setDiscAll] = useState(sameDisc);
  const totals = useMemo(() => safeTotals(expanded.lines, taxMode), [expanded, taxMode]);
  // Items added from a line ("Add new item") join the list at once, without reloading the page.
  const [added, setAdded] = useState<ItemBrandOpt[]>([]);
  const allOptions = useMemo(() => [...new Map([...options, ...added].map((o) => [o.id, o])).values()], [options, added]);
  const optMap = useMemo(() => new Map(allOptions.map((o) => [o.id, o])), [allOptions]);
  const itemChoices = useMemo(() => allOptions.map((x) => ({ value: x.id, label: `${x.itemName} — ${x.brandName}`, hint: `${x.itemCode} · stock ${formatQty(x.currentQty)} ${x.unit}` })), [allOptions]);
  const [quickAdd, setQuickAdd] = useState<{ line: number; name: string } | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const pickItem = (i: number, id: string | null, ob = id ? optMap.get(id) : undefined) => {
    const l = v.lines[i]!;
    setLine(i, { ...(l.note?.startsWith("Pasted:") ? { note: undefined } : {}), itemBrandId: id, kind: id ? "MATERIAL" : l.kind, unit: ob?.unit ?? l.unit, hsnSac: ob?.hsnCode ?? l.hsnSac, gstRate: ob?.gstRate ? n(ob.gstRate) : l.gstRate, description: l.description || (ob ? `${ob.itemName} – ${ob.brandName}` : "") });
  };
  const itemPicker = (l: SoLine, i: number) => (
    <SingleSelect
      ariaLabel={`Line ${i + 1} material`}
      options={itemChoices}
      value={kindOf(l) === "MATERIAL" ? (l.itemBrandId ?? null) : null}
      disabled={!!(l.floor && Number(l.floor) > 0) || kindOf(l) !== "MATERIAL"}
      placeholder={kindOf(l) === "MATERIAL" ? "Search the material" : "No stock item (service)"}
      searchPlaceholder="Type item, code or brand…"
      searchOnly
      onChange={(x) => pickItem(i, x)}
      onCreate={(text) => setQuickAdd({ line: i, name: text })}
      createLabel="Add new item"
    />
  );
  const project = projects.find((p) => p.id === v.projectId);
  const amend = mode === "amend";
  const headerLocked = amend;
  const cpoChoices = clientPos.filter((c) => (!v.projectId || c.projectId === v.projectId) && (!v.partyId || c.partyId === v.partyId));
  const origMap = new Map((original ?? []).map((l) => [l.id, l]));
  const diff = amend ? computeDiff(expandLines(original ?? [], initial.orderInstall).lines, expanded.lines, optMap) : [];

  async function save(confirm = false) {
    setBusy(true);
    if (v.orderInstall && !(Number(v.orderInstall.pct) > 0)) {
      setBusy(false);
      setErrors({ orderInstall: "Enter the installation %, or remove it." });
      toast.error("Enter the order installation %, or remove it.");
      return;
    }
    const bad = v.lines.findIndex((l) => kindOf(l) === "MATERIAL" && l.install && !installRate(l));
    if (bad >= 0) {
      setBusy(false);
      setErrors({ [`lines.${bad}.install`]: v.lines[bad]!.install!.basis === "PERCENT" ? "Enter the installation % (and the material rate)." : "Enter the installation ₹ per unit." });
      toast.error(`Line ${bad + 1}: enter the installation charge, or set it to None.`);
      return;
    }
    const lines = expanded.lines.map((l) => ({ id: l.id ?? null, clientPoLineId: l.clientPoLineId ?? null, itemBrandId: kindOf(l) === "MATERIAL" ? l.itemBrandId || null : null, kind: kindOf(l), description: l.description || null, part: l.part?.trim() || null, hsnSac: l.hsnSac || null, unit: l.unit || null, quantity: l.quantity, rate: l.rate, discountPct: l.discountPct, gstRate: l.gstRate, installBasis: l.installBasis ?? null, installValue: l.installValue ?? null }));
    const header = { deliveryDate: v.deliveryDate, deliveryAddress: v.deliveryAddress, deliverySchedule: v.deliverySchedule, billingSchedule: v.billingSchedule, paymentTerms: v.paymentTerms, notes: v.notes, lines };
    const base = { ...v, milestones: undefined };
    const schedule = initial.milestones !== undefined ? (useSchedule ? (v.milestones ?? []) : []) : undefined;
    const res = amend ? await callAction(requestSoAmendmentAction, soId!, { reason, ...header }) : soId ? await callAction(updateSalesOrderAction, soId, version!, { ...base, ...header }, { confirm }) : await callAction(createSalesOrderAction, { ...base, ...header, milestones: schedule }, { confirm });
    if (!res.ok) {
      setBusy(false);
      // Server line numbers count the saved (expanded) lines; map them back to the form's lines.
      const mapped: Record<string, string> = {};
      for (const [k, msg] of Object.entries(res.fieldErrors ?? {})) {
        const m = /^lines\.(\d+)\.(.+)$/.exec(k);
        const s = m ? expanded.src[Number(m[1])] : undefined;
        mapped[s ? (s.i < 0 ? "orderInstall" : `lines.${s.i}.${s.install ? "install" : m![2]}`) : k] = msg;
      }
      setErrors(mapped);
      toast.error(res.error);
      return;
    }
    const savedId = amend ? soId! : (res.data as { id: string }).id;
    // The order is saved; attach the client's PO document to it (it stays on the order's Documents panel).
    if (poFile && !amend) {
      setPoProgress(0);
      const up = await uploadAttachmentFile(poFile, { entityType: "sales_order", entityId: savedId, category: "CLIENT_PO", description: "Client purchase order" }, { onProgress: setPoProgress });
      setPoProgress(null);
      if (up.ok) setPoFile(null);
      else toast.warning(`Order saved, but the PO file was not attached: ${up.error} Upload it again from the order's documents.`);
    }
    setBusy(false);
    setDirty(false);
    const d = res.data as { confirmed?: boolean; confirmError?: string | null } | undefined;
    if (confirm && d?.confirmError) toast.warning(`Saved as draft, but not confirmed: ${d.confirmError}`);
    else toast.success(amend ? "Amendment request sent to Super Admin for approval." : d?.confirmed ? "Sales order confirmed — material planning updated." : soId ? "Sales order saved." : "Sales order saved as draft — confirm the order when ready.");
    router.push(`/sales-orders/${amend ? soId : res.data!.id}${amend ? "#amendments" : ""}`);
  }

  return (
    <form className="space-y-4 pb-24" noValidate onSubmit={(e) => { e.preventDefault(); save(); }}>
      {amend && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          This order is approved and locked. Edit the copy below and give a reason — a Super Admin must approve the request before anything changes. Lines already delivered or invoiced cannot go below those quantities.
        </div>
      )}
      <FormSection title="Order" description={amend ? "Project, client and contract cannot change in an amendment." : "Pick the project and client. Linking the client's PO is optional — when linked, quantities stay within the contract."}>
        <Field id="so-project" label="Project" required error={errors.projectId}>
          {(lockProject || headerLocked || mode === "edit") && project ? (
            <p className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-sm font-medium">{project.code} – {project.name}</p>
          ) : (
            <SingleSelect id="so-project" options={projects.map((p) => ({ value: p.id, label: p.name, hint: p.code }))} value={v.projectId} onChange={(x) => set({ projectId: x, clientPoId: null })} allowClear={false} placeholder="Select project" invalid={!!errors.projectId} />
          )}
        </Field>
        <Field id="so-party" label="Client" required error={errors.partyId} help={client ? `Tax: ${taxMode === "INTRA" ? "CGST + SGST (same state)" : "IGST (inter-state)"}` : undefined}>
          <SingleSelect id="so-party" options={clients.map((c) => ({ value: c.id, label: c.name, hint: c.gstin ?? "Unregistered", disabled: c.status !== "ACTIVE" }))} value={v.partyId} onChange={(x) => set({ partyId: x, clientPoId: null })} allowClear={false} disabled={headerLocked} placeholder="Select client" invalid={!!errors.partyId} />
          {!headerLocked && <Link href="/parties/new?type=client" className="mt-1 inline-block text-xs text-primary hover:underline">+ New client</Link>}
        </Field>
        <Field id="so-cpo" label="Client PO (optional)" error={errors.clientPoId} help={v.clientPoId && !initial.clientPoId ? "Tip: open the client PO and use “Sales order” to copy all its open lines." : undefined}>
          <SingleSelect id="so-cpo" options={cpoChoices.map((c) => ({ value: c.id, label: c.label, hint: c.hint }))} value={v.clientPoId} onChange={(x) => set({ clientPoId: x })} disabled={headerLocked} placeholder={cpoChoices.length ? "Not linked" : "No active client PO"} />
        </Field>
        {!amend && (
          <Field id="so-pofile" label="Upload PO (optional)" error={errors.poFile} help={poProgress !== null ? `Uploading… ${poProgress}%` : "The client's PO copy (PDF or photo). Attached to the order when you save."}>
            {poFile ? (
              <div className="flex h-9 items-center gap-2 rounded-md border bg-muted/40 px-3 text-sm">
                <FileUp className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{poFile.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{(poFile.size / 1024).toFixed(0)} KB</span>
                <Button type="button" variant="ghost" size="icon-sm" aria-label="Remove PO file" disabled={busy} onClick={() => setPoFile(null)}><X /></Button>
              </div>
            ) : (
              <Input
                id="so-pofile"
                type="file"
                accept="application/pdf,image/*"
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  e.target.value = "";
                  if (!f) return;
                  const bad = checkFileLocally(f, Number.MAX_SAFE_INTEGER);
                  if (bad) return void toast.error(bad);
                  setDirty(true);
                  setPoFile(f);
                }}
              />
            )}
          </Field>
        )}
        <Field id="so-date" label="Order date" required error={errors.orderDate}>
          <Input id="so-date" type="date" value={v.orderDate} disabled={headerLocked} onChange={(e) => set({ orderDate: e.target.value })} />
        </Field>
        <Field id="so-del" label="Deliver by" error={errors.deliveryDate} help="Becomes the 'required by' date for material planning.">
          <Input id="so-del" type="date" value={v.deliveryDate} onChange={(e) => set({ deliveryDate: e.target.value })} />
        </Field>
        <Field id="so-addr" label="Delivery address" error={errors.deliveryAddress}>
          <Input id="so-addr" value={v.deliveryAddress} onChange={(e) => set({ deliveryAddress: e.target.value })} />
        </Field>
      </FormSection>

      <section className="space-y-2">
        <div>
          <h2 className="text-sm font-semibold">What is being sold</h2>
          <p className="text-xs text-muted-foreground">Material lines need an item – brand: when the order is approved they become material requirements automatically (no re-entry). Each material line can carry its own installation charge (% of the rate or ₹ per unit) — it is billed as a separate installation line. Service / installation lines are billed but never planned or purchased.</p>
        </div>
        <div className="space-y-2 md:hidden">
          {v.lines.map((l, i) => <MobileLine key={l.key} l={l} i={i} setLine={setLine} picker={itemPicker(l, i)} errors={errors} orig={l.id ? origMap.get(l.id) : undefined} amend={amend} onRemove={() => set({ lines: v.lines.filter((_, j) => j !== i) })} canRemove={v.lines.length > 1 && !(l.floor && Number(l.floor) > 0)} taxMode={taxMode} />)}
        </div>
        <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
          <table className="w-full min-w-[860px] text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="w-8 px-2 py-2 text-left font-medium">#</th>
                <th className="px-2 py-2 text-left font-medium">Item – brand or description</th>
                <th className="w-20 px-2 py-2 text-left font-medium">Unit</th>
                <th className="w-28 px-2 py-2 text-right font-medium">Qty</th>
                <th className="w-32 px-2 py-2 text-right font-medium">Rate ₹</th>
                <th className="w-20 px-2 py-2 text-right font-medium">Disc %</th>
                <th className="w-24 px-2 py-2 text-right font-medium">GST %</th>
                <th className="w-32 px-2 py-2 text-right font-medium">Amount</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody className="divide-y">
              {v.lines.map((l, i) => {
                const o = l.id ? origMap.get(l.id) : undefined;
                const changed = (k: keyof SoLine) => amend && (!o || n(o[k] as string) !== n(l[k] as string));
                const amt = safeAmounts(l, taxMode);
                const err = (f: string) => errors[`lines.${i}.${f}`];
                return (
                  <tr key={l.key} className={cn("align-top", amend && !o && "bg-emerald-50/60 dark:bg-emerald-950/30")}>
                    <td className="px-2 py-2 text-xs text-muted-foreground">{i + 1}</td>
                    <td className="px-2 py-2">
                      <div className="flex gap-1">
                        <KindSelect l={l} i={i} setLine={setLine} />
                        <div className="min-w-0 flex-1">{itemPicker(l, i)}</div>
                      </div>
                      <Input aria-label={`Line ${i + 1} description`} className="mt-1 h-8 text-xs" placeholder="Description (required for services)" value={l.description ?? ""} onChange={(e) => setLine(i, { description: e.target.value })} aria-invalid={!!err("description")} />
                      <Input aria-label={`Line ${i + 1} part`} list="so-parts" className="mt-1 h-8 text-xs" placeholder="Part (optional, e.g. Swimming Pool)" value={l.part ?? ""} onChange={(e) => setLine(i, { part: e.target.value })} />
                      {(err("description") || err("itemBrandId")) && <p className="mt-1 text-xs text-destructive">{err("description") ?? err("itemBrandId")}</p>}
                      <InstallEditor l={l} i={i} setLine={setLine} taxMode={taxMode} error={err("install")} />
                      {l.note && <p className="mt-1 text-xs text-muted-foreground">{l.note}</p>}
                    </td>
                    <td className="px-2 py-2"><Input aria-label={`Line ${i + 1} unit`} value={l.unit ?? ""} onChange={(e) => setLine(i, { unit: e.target.value })} aria-invalid={!!err("unit")} /></td>
                    <td className="px-2 py-2">
                      <Input aria-label={`Line ${i + 1} quantity`} inputMode="decimal" className={cn("text-right", changed("quantity") && "border-amber-400 bg-amber-50 dark:border-amber-500/70 dark:bg-amber-950/40")} value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} aria-invalid={!!err("quantity")} />
                      {amend && o && changed("quantity") && <p className="mt-1 text-right text-[11px] text-muted-foreground">was {formatQty(o.quantity)}</p>}
                      {err("quantity") && <p className="mt-1 text-right text-xs text-destructive">{err("quantity")}</p>}
                    </td>
                    <td className="px-2 py-2">
                      <Input aria-label={`Line ${i + 1} rate`} inputMode="decimal" className={cn("text-right", changed("rate") && "border-amber-400 bg-amber-50 dark:border-amber-500/70 dark:bg-amber-950/40")} value={l.rate} onChange={(e) => setLine(i, { rate: e.target.value })} aria-invalid={!!err("rate")} />
                      {amend && o && changed("rate") && <p className="mt-1 text-right text-[11px] text-muted-foreground">was ₹{n(o.rate)}</p>}
                    </td>
                    <td className="px-2 py-2"><Input aria-label={`Line ${i + 1} discount`} inputMode="decimal" className="text-right" value={l.discountPct} onChange={(e) => setLine(i, { discountPct: e.target.value })} /></td>
                    <td className="px-2 py-2">
                      <select aria-label={`Line ${i + 1} GST`} className="h-9 w-full rounded-md border bg-card px-2 text-right text-sm" value={n(l.gstRate) || "0"} onChange={(e) => setLine(i, { gstRate: e.target.value })}>
                        {GST.map((g) => <option key={g} value={g}>{g}%</option>)}
                      </select>
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums">{amt ? formatINR(amt.total) : "—"}</td>
                    <td className="px-1 py-2">
                      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove line ${i + 1}`} disabled={v.lines.length <= 1 || !!(l.floor && Number(l.floor) > 0)} onClick={() => set({ lines: v.lines.filter((_, j) => j !== i) })}><Trash2 /></Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <datalist id="so-parts">{parts.map((p) => <option key={p} value={p} />)}</datalist>
        {errors.lines && <p className="text-xs text-destructive">{errors.lines}</p>}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => set({ lines: [...v.lines, { ...blank(), part: v.lines[v.lines.length - 1]?.part ?? "", discountPct: discAll || "0" }] })}><Plus /> Add line</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setPasteOpen(true)}><ClipboardPaste /> Paste from Excel</Button>
            </div>
            <PasteDialog
              open={pasteOpen}
              onOpenChange={setPasteOpen}
              options={allOptions}
              onAdd={(pasted) => {
                const empty = (l: SoLine) => !l.itemBrandId && !l.description && !l.quantity && !l.rate;
                const keep = v.lines.filter((l) => !empty(l));
                set({ lines: [...keep, ...pasted.map((l) => ({ ...l, discountPct: discAll || "0" }))] });
              }}
            />
            <OrderCharges
              discAll={discAll}
              setDiscAll={setDiscAll}
              applyDisc={() => set({ lines: v.lines.map((l) => ({ ...l, discountPct: discAll || "0" })) })}
              orderInstall={v.orderInstall ?? null}
              setOrderInstall={(oi) => set({ orderInstall: oi })}
              installAmount={expanded.lines.find((l) => l.installBasis === "ORDER_PERCENT")?.rate ?? null}
              error={errors.orderInstall}
            />
          </div>
          <div className="w-full max-w-xs space-y-2">
            <OrderSummary lines={expanded.lines} taxMode={taxMode} />
            <TotalsPanel totals={totals} mode={taxMode} className="rounded-xl border bg-card p-3" />
          </div>
        </div>
      </section>

      {mode === "create" && initial.milestones !== undefined && (
        <section className="space-y-2 rounded-xl border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Payment milestones</h2>
              <p className="text-xs text-muted-foreground">Default 50% advance · 40% on delivery · 10% on installation — edit freely. Billing by running bills? Keep only the advance here (e.g. 30% advance + 20% on drawings): each running bill then takes back the same % of the advance and the rest of the bill is due.</p>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={useSchedule} onCheckedChange={(c) => { setDirty(true); setUseSchedule(c === true); }} /> Bill by payment schedule
            </label>
          </div>
          {useSchedule && <MilestoneBuilder total={totals?.total ?? "0"} value={v.milestones ?? []} onChange={(m) => set({ milestones: m })} requireFull={false} error={errors.milestones} />}
        </section>
      )}

      <FormSection title="Schedules & terms">
        <Field id="so-dsched" label="Delivery schedule" error={errors.deliverySchedule}><Textarea id="so-dsched" rows={2} value={v.deliverySchedule} onChange={(e) => set({ deliverySchedule: e.target.value })} placeholder="e.g. 50% by 15 Dec, balance by 31 Jan" /></Field>
        <Field id="so-bsched" label="Billing schedule" error={errors.billingSchedule}><Textarea id="so-bsched" rows={2} value={v.billingSchedule} onChange={(e) => set({ billingSchedule: e.target.value })} /></Field>
        <Field id="so-pay" label="Payment terms" error={errors.paymentTerms} help={client?.paymentTermsDays != null ? `Client default: ${client.paymentTermsDays} days` : undefined}><Input id="so-pay" value={v.paymentTerms} onChange={(e) => set({ paymentTerms: e.target.value })} /></Field>
        <Field id="so-notes" label="Notes" error={errors.notes}><Textarea id="so-notes" rows={2} value={v.notes} onChange={(e) => set({ notes: e.target.value })} /></Field>
      </FormSection>

      {amend && (
        <section className="space-y-3 rounded-xl border border-amber-200 bg-card p-4 dark:border-amber-900/60">
          <h2 className="text-sm font-semibold">Change preview</h2>
          {diff.length ? (
            <ul className="space-y-1 text-sm">
              {diff.map((d, i) => <li key={i} className={cn("rounded-md px-2 py-1", d.kind === "added" ? "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200" : d.kind === "removed" ? "bg-rose-50 text-rose-900 dark:bg-rose-950/40 dark:text-rose-200" : "bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200")}>{d.text}</li>)}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">No line changes yet.</p>
          )}
          <Field id="so-reason" label="Reason for the change" required error={errors.reason} help="The Super Admin sees this with the change preview.">
            <Textarea id="so-reason" rows={2} value={reason} onChange={(e) => { setDirty(true); setReason(e.target.value); }} placeholder="e.g. Client increased the cement quantity by email dated …" />
          </Field>
        </section>
      )}

      <QuickAddItemDialog
        open={!!quickAdd}
        onOpenChange={(o) => !o && setQuickAdd(null)}
        initialName={quickAdd?.name ?? ""}
        options={allOptions}
        onAdded={(opt) => {
          setAdded((a) => [...a, opt]);
          if (quickAdd) pickItem(quickAdd.line, opt.id, opt);
        }}
      />

      <div className="sticky bottom-0 z-10 -mx-4 flex items-center justify-end gap-2 border-t bg-background/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
        {totals && <span className="mr-auto text-sm text-muted-foreground">Total <span className="font-semibold text-foreground">{formatINR(totals.total)}</span></span>}
        <Button type="button" variant="outline" onClick={() => router.back()}>Cancel</Button>
        <Button type={amend ? "submit" : "button"} variant={amend ? "default" : "outline"} disabled={busy || (amend && reason.trim().length < 5)} onClick={amend ? undefined : () => save(false)}>{amend ? "Send amendment request" : "Save draft"}</Button>
        {!amend && <Button type="button" disabled={busy} onClick={() => save(true)} title="Saves and confirms the order: it is locked and material planning starts.">Save &amp; confirm order</Button>}
      </div>
    </form>
  );
}

function MobileLine({ l, i, setLine, picker, errors, orig, amend, onRemove, canRemove, taxMode }: { l: SoLine; i: number; setLine: (i: number, p: Partial<SoLine>) => void; picker: React.ReactNode; errors: Record<string, string>; orig?: SoLine; amend: boolean; onRemove: () => void; canRemove: boolean; taxMode: "INTRA" | "INTER" }) {
  const amt = safeAmounts(l, taxMode);
  return (
    <div className={cn("space-y-2 rounded-xl border bg-card p-3", amend && !orig && "border-emerald-300 dark:border-emerald-800")}>
      <div className="flex items-center justify-between text-xs text-muted-foreground"><span>Line {i + 1}</span><Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove line ${i + 1}`} disabled={!canRemove} onClick={onRemove}><Trash2 /></Button></div>
      <KindSelect l={l} i={i} setLine={setLine} />
      {picker}
      <Input aria-label={`Line ${i + 1} description`} placeholder="Description" value={l.description ?? ""} onChange={(e) => setLine(i, { description: e.target.value })} />
      <Input aria-label={`Line ${i + 1} part`} list="so-parts" placeholder="Part (optional, e.g. Swimming Pool)" value={l.part ?? ""} onChange={(e) => setLine(i, { part: e.target.value })} />
      <InstallEditor l={l} i={i} setLine={setLine} taxMode={taxMode} error={errors[`lines.${i}.install`]} />
      <div className="grid grid-cols-3 gap-2">
        <Input aria-label={`Line ${i + 1} quantity`} inputMode="decimal" placeholder="Qty" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} />
        <Input aria-label={`Line ${i + 1} unit`} placeholder="Unit" value={l.unit ?? ""} onChange={(e) => setLine(i, { unit: e.target.value })} />
        <Input aria-label={`Line ${i + 1} rate`} inputMode="decimal" placeholder="Rate ₹" value={l.rate} onChange={(e) => setLine(i, { rate: e.target.value })} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1 text-xs text-muted-foreground">
          Disc %
          <Input aria-label={`Line ${i + 1} discount`} inputMode="decimal" value={l.discountPct} onChange={(e) => setLine(i, { discountPct: e.target.value })} />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          GST %
          <select aria-label={`Line ${i + 1} GST`} className="h-9 w-full rounded-md border bg-card px-2 text-sm text-foreground" value={n(l.gstRate) || "0"} onChange={(e) => setLine(i, { gstRate: e.target.value })}>
            {GST.map((g) => <option key={g} value={g}>{g}%</option>)}
          </select>
        </label>
      </div>
      {orig && amend && (n(orig.quantity) !== n(l.quantity) || n(orig.rate) !== n(l.rate)) && <p className="text-xs text-amber-800 dark:text-amber-300">was {formatQty(orig.quantity)} @ ₹{n(orig.rate)}</p>}
      {l.note && <p className="text-xs text-muted-foreground">{l.note}</p>}
      {(errors[`lines.${i}.quantity`] || errors[`lines.${i}.description`]) && <p className="text-xs text-destructive">{errors[`lines.${i}.quantity`] ?? errors[`lines.${i}.description`]}</p>}
      <p className="text-right text-sm tabular-nums">{amt ? formatINR(amt.total) : "—"}</p>
    </div>
  );
}

/** Paste rows copied from Excel: Part · Item · Brand · Unit · Qty · Rate (· GST %). */
function PasteDialog({ open, onOpenChange, options, onAdd }: { open: boolean; onOpenChange: (o: boolean) => void; options: ItemBrandOpt[]; onAdd: (lines: SoLine[]) => void }) {
  const [text, setText] = useState("");
  const r = useMemo(() => (text.trim() ? parseSoPaste(text, options) : null), [text, options]);
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} wide title="Paste lines from Excel" description="Paste rows copied from Excel (Ctrl+C / Ctrl+V), or choose a CSV file. Columns in this order:">
      {(close) => (
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap gap-1">{PASTE_COLUMNS.map((c) => <span key={c} className="rounded-md border bg-muted/40 px-2 py-0.5 text-xs">{c}</span>)}</div>
          <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
            <li>Brand <b>Service</b> = a service / lump-sum line (billed, not planned), e.g. “Fittings (lump sum)”.</li>
            <li>Items are matched by item name or code and brand name. Brand can be empty if the item has only one brand.</li>
            <li>Rows without a quantity (e.g. RO) are skipped. A heading row is ignored.</li>
          </ul>
          <Textarea aria-label="Pasted rows" rows={8} className="font-mono text-xs" placeholder={"Swimming Pool\tPump 3 HP\tPentair\tNos\t3\t149724"} value={text} onChange={(e) => setText(e.target.value)} />
          <label className="block space-y-1 text-xs text-muted-foreground">
              Or choose a CSV file (same columns, first row may be headings)
              <input type="file" accept=".csv,.tsv,.txt,text/csv" className="block w-full text-xs text-foreground file:mr-2 file:rounded-md file:border file:bg-muted file:px-2 file:py-1" onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setText(await f.text()); }} />
            </label>
          {r && (
            <div className="space-y-1 rounded-md border bg-muted/30 p-2 text-xs">
              <p><b>{r.lines.length}</b> lines: {r.matched} matched · {r.services} services · <span className={cn(r.toPick > 0 && "font-medium text-amber-700 dark:text-amber-300")}>{r.toPick} to pick</span>{r.skipped.length > 0 && ` · ${r.skipped.length} skipped`}</p>
              {r.skipped.length > 0 && <p className="text-muted-foreground">Skipped: {r.skipped.slice(0, 8).map((s) => `row ${s.row} ${s.text} (${s.reason})`).join("; ")}{r.skipped.length > 8 ? " …" : ""}</p>}
              {r.toPick > 0 && <p className="text-muted-foreground">Lines “to pick” are added with their name; choose the material on each (or use “Add new item”) before saving.</p>}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={close}>Cancel</Button>
            <Button type="button" disabled={!r?.lines.length} onClick={() => { onAdd(r!.lines); setText(""); close(); toast.success(`${r!.lines.length} lines added.`); }}>Add {r?.lines.length ?? 0} lines</Button>
          </div>
        </div>
      )}
    </FormDialog>
  );
}

/** Order discount (applied to every line) and one installation % on the whole order. */
function OrderCharges({ discAll, setDiscAll, applyDisc, orderInstall, setOrderInstall, installAmount, error }: { discAll: string; setDiscAll: (s: string) => void; applyDisc: () => void; orderInstall: OrderInstall | null; setOrderInstall: (oi: OrderInstall | null) => void; installAmount: string | null; error?: string }) {
  return (
    <div className="max-w-md space-y-2 rounded-xl border bg-card p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-44 text-muted-foreground">Discount on all lines</span>
        <Input aria-label="Discount % on all lines" inputMode="decimal" className="h-8 w-20 text-right" placeholder="%" value={discAll} onChange={(e) => setDiscAll(e.target.value)} />
        <span className="text-muted-foreground">%</span>
        <Button type="button" size="sm" variant="outline" onClick={applyDisc}>Apply</Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-44 text-muted-foreground">Installation, testing &amp; commissioning</span>
        {orderInstall ? (
          <>
            <Input aria-label="Installation % on the order" inputMode="decimal" className="h-8 w-20 text-right" placeholder="%" value={orderInstall.pct} onChange={(e) => setOrderInstall({ ...orderInstall, pct: e.target.value, description: "" })} aria-invalid={!!error} />
            <span className="text-muted-foreground">%</span>
            <select aria-label="Installation GST" className="h-8 rounded-md border bg-card px-2 text-sm" value={n(orderInstall.gstRate) || "18"} onChange={(e) => setOrderInstall({ ...orderInstall, gstRate: e.target.value })}>
              {GST.map((g) => <option key={g} value={g}>GST {g}%</option>)}
            </select>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Remove installation charge" onClick={() => setOrderInstall(null)}><X /></Button>
          </>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={() => setOrderInstall({ id: null, description: "", pct: "", gstRate: "18", hsnSac: "" })}><Plus /> Add %</Button>
        )}
      </div>
      {orderInstall && installAmount && <p className="text-xs text-muted-foreground">= {formatINR(installAmount)} ({orderInstall.pct}% of the total after discount)</p>}
      {error && <p className="text-xs text-destructive">{error}</p>}
      <p className="text-xs text-muted-foreground">Discount is set on every line (you can still change a single line). Installation is one line on the order, worked out from the total after discount.</p>
    </div>
  );
}

/** Part totals and the order build-up: total → less discount → after discount → installation. */
function OrderSummary({ lines, taxMode }: { lines: SoLine[]; taxMode: "INTRA" | "INTER" }) {
  const rows = lines.map((l) => ({ l, a: safeAmounts(l, taxMode) }));
  const supply = rows.filter((r) => r.l.installBasis !== "ORDER_PERCENT");
  const inst = rows.find((r) => r.l.installBasis === "ORDER_PERCENT");
  const byPart = new Map<string, string>();
  for (const r of supply) {
    const k = (r.l.part ?? "").trim() || "Other";
    byPart.set(k, addMoney(byPart.get(k) ?? "0.00", r.a?.gross ?? "0.00"));
  }
  const gross = addMoney("0.00", ...supply.map((r) => r.a?.gross ?? "0.00"));
  const after = addMoney("0.00", ...supply.map((r) => r.a?.taxable ?? "0.00"));
  const disc = subMoney(gross, after);
  const hasParts = supply.some((r) => (r.l.part ?? "").trim());
  if (!hasParts && Number(disc) === 0 && !inst) return null;
  const row = (label: string, value: string, strong = false) => (
    <div key={label} className={cn("flex justify-between gap-3", strong && "font-medium")}><span className="text-muted-foreground">{label}</span><span className="tabular-nums">{formatINR(value)}</span></div>
  );
  return (
    <div className="space-y-1 rounded-xl border bg-card p-3 text-sm">
      {hasParts && [...byPart].map(([k, val]) => row(k, val))}
      {row("Total", gross, true)}
      {Number(disc) !== 0 && row("Less discount", disc)}
      {Number(disc) !== 0 && row("Total after discount", after, true)}
      {inst?.a && row(`Installation @${Number(inst.l.installValue)}%`, inst.a.taxable)}
    </div>
  );
}

function KindSelect({ l, i, setLine }: { l: SoLine; i: number; setLine: (i: number, p: Partial<SoLine>) => void }) {
  const locked = !!(l.floor && Number(l.floor) > 0);
  return (
    <select aria-label={`Line ${i + 1} type`} disabled={locked} className="h-9 shrink-0 rounded-md border bg-card px-2 text-sm" value={kindOf(l) === "MATERIAL" ? "MATERIAL" : "SERVICE"} onChange={(e) => { const k = e.target.value as SoLineKind; setLine(i, k === "MATERIAL" ? { kind: k } : { kind: k, itemBrandId: null, install: null }); }}>
      {KIND_CHOICES.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
    </select>
  );
}

/** Per-material-line installation charge: None, % of the material's net rate, or ₹ per unit (same quantity). */
function InstallEditor({ l, i, setLine, taxMode, error }: { l: SoLine; i: number; setLine: (i: number, p: Partial<SoLine>) => void; taxMode: "INTRA" | "INTER"; error?: string }) {
  if (kindOf(l) !== "MATERIAL") return null;
  const inst = l.install ?? null;
  const rate = installRate(l);
  const amt = rate ? safeAmounts({ ...l, rate, discountPct: "0" }, taxMode) : null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-muted-foreground">Installation</span>
      <select
        aria-label={`Line ${i + 1} installation`}
        className="h-8 rounded-md border bg-card px-2 text-xs"
        value={inst?.basis ?? ""}
        onChange={(e) => {
          const b = e.target.value as InstallBasis | "";
          setLine(i, { install: b ? { key: inst?.key ?? newId(), id: inst?.id ?? null, basis: b, value: inst?.basis === b ? inst.value : "" } : null });
        }}
      >
        <option value="">None</option>
        <option value="PERCENT">% of rate</option>
        <option value="PER_UNIT">₹ per unit</option>
      </select>
      {inst && (
        <Input aria-label={`Line ${i + 1} installation ${inst.basis === "PERCENT" ? "percent" : "rupees per unit"}`} inputMode="decimal" className="h-8 w-24 text-right text-xs" placeholder={inst.basis === "PERCENT" ? "%" : "₹ / unit"} value={inst.value} onChange={(e) => setLine(i, { install: { ...inst, value: e.target.value } })} aria-invalid={!!error} />
      )}
      {inst && rate && <span className="text-muted-foreground tabular-nums">= ₹{rate} / {l.unit || "unit"}{amt ? ` · ${formatINR(amt.total)}` : ""}</span>}
      {error && <p className="w-full text-destructive">{error}</p>}
    </div>
  );
}

type Diff = { kind: "added" | "removed" | "changed"; text: string };

function label(l: { itemBrandId?: string | null; description?: string | null }, optMap: Map<string, ItemBrandOpt>) {
  const o = l.itemBrandId ? optMap.get(l.itemBrandId) : undefined;
  return l.description || (o ? `${o.itemName} – ${o.brandName}` : "Line");
}

export function computeDiff(before: { id?: string | null; itemBrandId?: string | null; description?: string | null; quantity: string; rate: string; gstRate: string; unit?: string | null }[], after: { id?: string | null; itemBrandId?: string | null; description?: string | null; quantity: string; rate: string; gstRate: string; unit?: string | null }[], optMap: Map<string, ItemBrandOpt> = new Map()): Diff[] {
  const out: Diff[] = [];
  const afterIds = new Set(after.map((l) => l.id).filter(Boolean));
  for (const b of before) if (b.id && !afterIds.has(b.id)) out.push({ kind: "removed", text: `Removed: ${label(b, optMap)} (${formatQty(b.quantity)} ${b.unit ?? ""})` });
  for (const a of after) {
    const b = a.id ? before.find((x) => x.id === a.id) : undefined;
    if (!b) {
      out.push({ kind: "added", text: `Added: ${label(a, optMap)} — ${formatQty(a.quantity || "0")} ${a.unit ?? ""} @ ₹${n(a.rate) || "0"}` });
      continue;
    }
    const parts: string[] = [];
    if (n(b.quantity) !== n(a.quantity)) parts.push(`qty ${formatQty(b.quantity)} → ${formatQty(a.quantity || "0")}`);
    if (n(b.rate) !== n(a.rate)) parts.push(`rate ₹${n(b.rate)} → ₹${n(a.rate) || "0"}`);
    if (n(b.gstRate) !== n(a.gstRate)) parts.push(`GST ${n(b.gstRate)}% → ${n(a.gstRate)}%`);
    if ((b.itemBrandId ?? null) !== (a.itemBrandId ?? null) || (b.description ?? "") !== (a.description ?? "")) parts.push(`item/description changed`);
    if (parts.length) out.push({ kind: "changed", text: `${label(a, optMap)}: ${parts.join(", ")}` });
  }
  return out;
}
