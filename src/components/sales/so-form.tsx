"use client";

import { ClipboardPaste, FileUp, Plus, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { TotalsPanel, itemLineText, safeAmounts, safeTotals, type EditableLine, type ItemBrandOpt } from "@/components/commercial/lines-editor";
import { BrandChecks, allowedOf as allowedOfLine, pickItem as pickItemPatch, toggleBrand as toggleBrandPatch, useItemBrands } from "@/components/commercial/item-brands";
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
import { applyExtraDiscount, orderInstallAmount, type ExtraDiscount, type ExtraDiscountResult } from "@/modules/sales/sales-order.shared";
import { defaultChoices } from "@/modules/parties/addresses";
import { AddressPickers } from "./address-pickers";
import type { ClientOpt, ProjectOpt } from "./cpo-form";
import { FormDialog } from "@/components/shared/dialogs";
import { PASTE_COLUMNS, parseSoPaste } from "./so-paste";

export type SoLineKind = "MATERIAL" | "SERVICE" | "INSTALLATION";
export type InstallBasis = "PERCENT" | "PER_UNIT";
/** Installation charge entered on a material line; saved as its own INSTALLATION line right after it. */
export type SoInstall = { key: string; id?: string | null; basis: InstallBasis; value: string };
export type SoLine = EditableLine & { itemDiscountPct?: string | null; itemId?: string | null; allowedItemBrandIds?: string[]; clientPoLineId?: string | null; floor?: string; kind?: SoLineKind | null; part?: string | null; install?: SoInstall | null; installBasis?: InstallBasis | "ORDER_PERCENT" | null; installValue?: string | null };
/** One installation charge for the whole order: pct % of all other lines after discount (e.g. "@12%"). */
export type OrderInstall = { id?: string | null; description: string; pct: string; gstRate: string; hsnSac: string };
export const ORDER_INSTALL_LABEL = "Drawings, Installation, Testing & Commissioning";
/**
 * Line type choices. "Supply / Installation" is a material line with its installation charge switched on (saved as
 * the material line + its INSTALLATION line). Older INSTALLATION lines show (and save) as they are under "Service / Installation".
 */
type KindChoice = "MATERIAL" | "SUPPLY_INSTALL" | "SERVICE";
const KIND_CHOICES: { value: KindChoice; label: string }[] = [
  { value: "MATERIAL", label: "Material / Supply" },
  { value: "SUPPLY_INSTALL", label: "Supply / Installation" },
  { value: "SERVICE", label: "Service / Installation" },
];
const choiceOf = (l: SoLine): KindChoice => (kindOf(l) !== "MATERIAL" ? "SERVICE" : l.install ? "SUPPLY_INSTALL" : "MATERIAL");
/** Material lines (with an item – brand) drive material planning; services / installation never do. */
const kindOf = (l: SoLine): SoLineKind => l.kind ?? (l.itemBrandId ? "MATERIAL" : "SERVICE");
/** Brands ticked as allowed on a line (older lines: just their one brand). */
export const allowedOf = (l: SoLine): string[] => allowedOfLine(l);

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
 * the extra discount on the order (if any) is then shared across them; the order-level installation charge (if any)
 * is the last line, worked out from the discounted total. In the form `discountPct` is the line's own discount; in
 * the result it is the discount actually applied and `itemDiscountPct` keeps the line's own.
 */
export function expandLines(lines: SoLine[], orderInstall?: OrderInstall | null, extraDiscount?: ExtraDiscount | null) {
  let out: SoLine[] = [];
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
  const withOwn = out.map((l) => ({ ...l, itemDiscountPct: l.discountPct }));
  const extra = applyExtraDiscount(withOwn, extraDiscount);
  out = withOwn.map((l, i) => ({ ...l, discountPct: extra.pcts[i] ?? l.discountPct }));
  const oiRate = orderInstall ? orderInstallPreview(out, orderInstall.pct) : null;
  if (orderInstall && oiRate) {
    out.push({ key: orderInstall.id ?? "order-install", id: orderInstall.id ?? null, kind: "INSTALLATION", itemBrandId: null, description: orderInstall.description || `${ORDER_INSTALL_LABEL} @${Number(orderInstall.pct)}%`, hsnSac: orderInstall.hsnSac, unit: "Job", quantity: "1", rate: oiRate, discountPct: "0", itemDiscountPct: "0", gstRate: orderInstall.gstRate || "18", installBasis: "ORDER_PERCENT", installValue: String(Number(orderInstall.pct)) });
    src.push({ i: -1, install: true });
  }
  return { lines: out, src, extra };
}
export type CpoOpt = { id: string; label: string; hint: string; projectId: string; partyId: string };

export type SoFormValues = {
  projectId: string | null;
  partyId: string | null;
  clientPoId: string | null;
  orderDate: string;
  deliveryDate: string;
  deliveryAddress: string;
  /** Bill-to: a client address id or "REGISTERED"; ship-to: an address id or "MANUAL" (typed delivery address). */
  billToAddressId: string | null;
  shipToAddressId: string | null;
  /** What running bills claim: delivered (challan) value, or payment-term instalments. */
  billingMethod: "DELIVERY" | "TERMS";
  /** Labels of addresses the order uses that are no longer active (still shown in the pickers). */
  addressLabels?: Record<string, string>;
  deliverySchedule: string;
  billingSchedule: string;
  paymentTerms: string;
  notes: string;
  lines: SoLine[];
  /** One installation charge on the whole order (% of the total after discount). */
  orderInstall?: OrderInstall | null;
  /** Extra discount on the order total, on top of the line discounts (% or ₹). */
  extraDiscount?: ExtraDiscount | null;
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
  // GST follows the bill-to state (the server also lets a linked client PO's place of supply decide).
  const billToState = client?.addresses?.find((x) => x.id === v.billToAddressId)?.stateCode ?? client?.stateCode;
  const taxMode = taxModeFor(companyStateCode, billToState);
  const expanded = useMemo(() => expandLines(v.lines, v.orderInstall, v.extraDiscount), [v.lines, v.orderInstall, v.extraDiscount]);
  const parts = useMemo(() => [...new Set(v.lines.map((l) => (l.part ?? "").trim()).filter(Boolean))], [v.lines]);
  const sameDisc = v.lines.every((l) => Number(l.discountPct || 0) === Number(v.lines[0]?.discountPct || 0)) ? String(Number(v.lines[0]?.discountPct || 0) || "") : "";
  const [discAll, setDiscAll] = useState(sameDisc);
  const totals = useMemo(() => safeTotals(expanded.lines, taxMode), [expanded, taxMode]);
  // Items added from a line ("Add new item") join the list at once, without reloading the page.
  const [added, setAdded] = useState<ItemBrandOpt[]>([]);
  const allOptions = useMemo(() => [...new Map([...options, ...added].map((o) => [o.id, o])).values()], [options, added]);
  const optMap = useMemo(() => new Map(allOptions.map((o) => [o.id, o])), [allOptions]);
  // The search lists each item once; its brands are ticked below the line.
  const ib = useItemBrands(allOptions);
  const { brandsByItem, itemChoices, itemIdOf } = ib;
  const [quickAdd, setQuickAdd] = useState<{ line: number; name: string } | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  /** Picks an item: an item with one brand gets it ticked; otherwise the user ticks the allowed brands. `tick` adds one brand (quick add). */
  const pickItem = (i: number, itemId: string | null, tick?: ItemBrandOpt) => {
    const l = v.lines[i]!;
    const { patch, first, sameItem } = pickItemPatch(l, itemId, ib, tick);
    setLine(i, {
      ...(l.note?.startsWith("Pasted:") ? { note: undefined } : {}),
      ...patch,
      kind: itemId ? "MATERIAL" : l.kind,
      unit: first?.unit ?? l.unit,
      hsnSac: first?.hsnCode ?? l.hsnSac,
      gstRate: first?.gstRate ? n(first.gstRate) : l.gstRate,
      description: sameItem && l.description ? l.description : first ? itemLineText(first) : (l.description ?? ""),
    });
  };
  const toggleBrand = (i: number, id: string, on: boolean) => setLine(i, toggleBrandPatch(v.lines[i]!, id, on));
  const brandChecks = (l: SoLine, i: number) => {
    const itemId = itemIdOf(l);
    if (kindOf(l) !== "MATERIAL" || !itemId) return null;
    const brands = brandsByItem.get(itemId) ?? [];
    return (
      <BrandChecks
        line={i}
        brands={brands}
        ticked={allowedOf(l)}
        error={errors[`lines.${i}.itemBrandId`]}
        onToggle={(id, on) => toggleBrand(i, id, on)}
        onAddBrand={() => setQuickAdd({ line: i, name: brands[0]?.itemName ?? l.description ?? "" })}
      />
    );
  };
  const itemPicker = (l: SoLine, i: number) => (
    <SingleSelect
      ariaLabel={`Line ${i + 1} material`}
      options={itemChoices}
      value={kindOf(l) === "MATERIAL" ? itemIdOf(l) : null}
      disabled={!!(l.floor && Number(l.floor) > 0) || kindOf(l) !== "MATERIAL"}
      placeholder={kindOf(l) === "MATERIAL" ? "Search the item" : "No stock item (service)"}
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
  const diff = amend ? computeDiff(expandLines(original ?? [], initial.orderInstall, initial.extraDiscount).lines, expanded.lines, optMap) : [];

  async function save(confirm = false) {
    setBusy(true);
    if (v.orderInstall && !(Number(v.orderInstall.pct) > 0)) {
      setBusy(false);
      setErrors({ orderInstall: "Enter the installation %, or remove it." });
      toast.error("Enter the order installation %, or remove it.");
      return;
    }
    if (v.extraDiscount && (!(Number(v.extraDiscount.value) > 0) || expanded.extra.error)) {
      setBusy(false);
      const msg = expanded.extra.error ?? "Enter the extra discount, or remove it.";
      setErrors({ extraDiscount: msg });
      toast.error(msg);
      return;
    }
    const noBrand = v.lines.findIndex((l) => kindOf(l) === "MATERIAL" && itemIdOf(l) && !allowedOf(l).length);
    if (noBrand >= 0) {
      setBusy(false);
      setErrors({ [`lines.${noBrand}.itemBrandId`]: "Tick at least one allowed brand." });
      toast.error(`Line ${noBrand + 1}: tick at least one allowed brand.`);
      return;
    }
    const bad = v.lines.findIndex((l) => kindOf(l) === "MATERIAL" && l.install && !installRate(l));
    if (bad >= 0) {
      setBusy(false);
      setErrors({ [`lines.${bad}.install`]: v.lines[bad]!.install!.basis === "PERCENT" ? "Enter the installation % (and the material rate)." : "Enter the installation ₹ per unit." });
      toast.error(`Line ${bad + 1}: enter the installation charge, or set it to None.`);
      return;
    }
    const lines = expanded.lines.map((l) => ({ id: l.id ?? null, clientPoLineId: l.clientPoLineId ?? null, itemBrandId: kindOf(l) === "MATERIAL" ? (allowedOf(l)[0] ?? null) : null, allowedItemBrandIds: kindOf(l) === "MATERIAL" ? allowedOf(l) : [], kind: kindOf(l), description: l.description || null, part: l.part?.trim() || null, hsnSac: l.hsnSac || null, unit: l.unit || null, quantity: l.quantity, rate: l.rate, discountPct: l.discountPct, itemDiscountPct: l.itemDiscountPct ?? l.discountPct, gstRate: l.gstRate, installBasis: l.installBasis ?? null, installValue: l.installValue ?? null }));
    const header = { deliveryDate: v.deliveryDate, billingMethod: v.billingMethod, ...(v.partyId ? { billToAddressId: v.billToAddressId ?? undefined, shipToAddressId: v.shipToAddressId ?? undefined } : {}), deliveryAddress: v.deliveryAddress, deliverySchedule: v.deliverySchedule, billingSchedule: v.billingSchedule, paymentTerms: v.paymentTerms, notes: v.notes, extraDiscount: v.extraDiscount ?? null, lines };
    const base = { ...v, milestones: undefined, addressLabels: undefined };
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
            <SingleSelect id="so-project" options={projects.map((p) => ({ value: p.id, label: p.name, hint: p.code }))} value={v.projectId} onChange={(x) => {
                // A project that records its client fills the client (with that client's default addresses) when none is chosen yet.
                const own = projects.find((p) => p.id === x)?.clientId;
                const c = own && !v.partyId ? clients.find((cl) => cl.id === own && cl.status === "ACTIVE") : undefined;
                set({ projectId: x, clientPoId: null, ...(c ? { partyId: c.id, ...defaultChoices(c) } : {}) });
              }} allowClear={false} placeholder="Select project" invalid={!!errors.projectId} />
          )}
        </Field>
        <Field id="so-party" label="Client" required error={errors.partyId} help={client ? `Tax: ${taxMode === "INTRA" ? "CGST + SGST (same state)" : "IGST (inter-state)"}` : undefined}>
          <SingleSelect id="so-party" options={clients.map((c) => ({ value: c.id, label: c.name, hint: c.gstin ?? "Unregistered", disabled: c.status !== "ACTIVE" }))} value={v.partyId} onChange={(x) => set({ partyId: x, clientPoId: null, ...defaultChoices(clients.find((c) => c.id === x)) })} allowClear={false} disabled={headerLocked} placeholder="Select client" invalid={!!errors.partyId} />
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
        <AddressPickers client={client} billToAddressId={v.billToAddressId} shipToAddressId={v.shipToAddressId} deliveryAddress={v.deliveryAddress} onChange={set} errors={errors} keep={initial.addressLabels} />
      </FormSection>

      <section className="space-y-2">
        <div>
          <h2 className="text-sm font-semibold">What is being sold</h2>
          <p className="text-xs text-muted-foreground">Pick the item, then tick the brands the client allows — any of them can be bought and sent to site. When the order is confirmed, material lines become material planning automatically. “Supply / Installation” adds an installation charge to a material line; “Service / Installation” lines are billed but never planned or bought.</p>
        </div>
        <div className="space-y-2 md:hidden">
          {v.lines.map((l, i) => <MobileLine key={l.key} l={l} i={i} setLine={setLine} picker={<>{itemPicker(l, i)}{brandChecks(l, i)}</>} errors={errors} orig={l.id ? origMap.get(l.id) : undefined} amend={amend} onRemove={() => set({ lines: v.lines.filter((_, j) => j !== i) })} canRemove={v.lines.length > 1 && !(l.floor && Number(l.floor) > 0)} taxMode={taxMode} />)}
        </div>
        <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
          {/* Fixed layout: the item column takes the space left after the number columns, so a long description wraps instead of squeezing them. */}
          <table className="w-full min-w-[900px] table-fixed text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="w-8 px-2 py-2 text-left font-medium">#</th>
                <th className="px-2 py-2 text-left font-medium">Item, allowed brands &amp; description</th>
                <th className="w-20 px-2 py-2 text-left font-medium">Unit</th>
                <th className="w-24 px-2 py-2 text-right font-medium">Qty</th>
                <th className="w-28 px-2 py-2 text-right font-medium">Rate ₹</th>
                <th className="w-20 px-2 py-2 text-right font-medium">Disc %</th>
                <th className="w-24 px-2 py-2 text-right font-medium">GST %</th>
                <th className="w-28 px-2 py-2 text-right font-medium">Amount</th>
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
                      {brandChecks(l, i)}
                      <Textarea aria-label={`Line ${i + 1} description`} rows={1} className="mt-1 max-h-48 min-h-8 px-2 py-1.5 text-xs md:text-xs" placeholder="Description (required for services)" value={l.description ?? ""} onChange={(e) => setLine(i, { description: e.target.value })} aria-invalid={!!err("description")} />
                      <Input aria-label={`Line ${i + 1} part`} list="so-parts" className="mt-1 h-8 text-xs" placeholder="Part (optional, e.g. Swimming Pool)" value={l.part ?? ""} onChange={(e) => setLine(i, { part: e.target.value })} />
                      {err("description") && <p className="mt-1 text-xs text-destructive">{err("description")}</p>}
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
        {Number(expanded.extra.amount) > 0 && <p className="text-xs text-muted-foreground">Line amounts are before the extra discount on the total — it is taken off in the totals below.</p>}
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
              extra={v.extraDiscount ?? null}
              setExtra={(e) => { setErrors((er) => ({ ...er, extraDiscount: "" })); set({ extraDiscount: e }); }}
              extraResult={expanded.extra}
              extraError={errors.extraDiscount || (v.extraDiscount ? (expanded.extra.error ?? undefined) : undefined)}
              orderInstall={v.orderInstall ?? null}
              setOrderInstall={(oi) => set({ orderInstall: oi })}
              installAmount={expanded.lines.find((l) => l.installBasis === "ORDER_PERCENT")?.rate ?? null}
              error={errors.orderInstall}
            />
          </div>
          <div className="w-full max-w-xs space-y-2">
            <OrderSummary lines={expanded.lines} taxMode={taxMode} extra={v.extraDiscount ?? null} />
            <TotalsPanel totals={totals} mode={taxMode} className="rounded-xl border bg-card p-3" />
          </div>
        </div>
      </section>

      <section className="space-y-2 rounded-xl border bg-card p-4">
        <div>
          <h2 className="text-sm font-semibold">How running bills claim this order</h2>
          <p className="text-xs text-muted-foreground">Fixed once the first running bill is raised (a Super Admin amendment can change it only while no bill exists).</p>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {([
            ["DELIVERY", "Delivery (challan) value", "Each bill claims the material dispatched and services done, at order rates. Advance-type terms (advance, on order, on drawings) are claimed on the first bill and recovered as a % of each later bill."],
            ["TERMS", "Payment milestones", "Each bill claims the payment milestones that have fallen due: advance on approval, “on delivery” as material is delivered, other milestones once marked reached. Per item or on the total, as set on each milestone below."],
          ] as const).map(([key, title, help]) => (
            <label key={key} className={cn("flex cursor-pointer gap-3 rounded-lg border p-3", v.billingMethod === key ? "border-primary ring-2 ring-primary/30" : "hover:bg-accent")}>
              <input type="radio" name="so-billing-method" className="mt-1" checked={v.billingMethod === key} onChange={() => set({ billingMethod: key })} />
              <span>
                <span className="block text-sm font-medium">{title}</span>
                <span className="block text-xs text-muted-foreground">{help}</span>
              </span>
            </label>
          ))}
        </div>
        {errors.billingMethod && <p className="text-xs text-destructive">{errors.billingMethod}</p>}
      </section>

      {mode === "create" && initial.milestones !== undefined && (
        <section className="space-y-2 rounded-xl border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Payment milestones</h2>
              <p className="text-xs text-muted-foreground">{v.billingMethod === "TERMS" ? "Payment-milestone billing: the milestones should add up to 100%. Each running bill claims the milestones that have fallen due — per item or on the total, as set on each one." : "Delivery billing: keep only the advance-type terms here (e.g. 30% advance + 20% on drawings). The first running bill claims them (with GST); later bills claim delivered value and recover the same % of the advance."}</p>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={useSchedule} onCheckedChange={(c) => { setDirty(true); setUseSchedule(c === true); }} /> Bill by payment schedule
            </label>
          </div>
          {useSchedule && v.billingMethod === "DELIVERY" && (v.milestones ?? []).some((m) => !["ADVANCE", "ON_ORDER", "ON_DRAWINGS"].includes(m.trigger)) && (
            <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              With delivery billing, only advance-type milestones (advance, on order, on drawings) are claimed on running bills — the others ({(v.milestones ?? []).filter((m) => !["ADVANCE", "ON_ORDER", "ON_DRAWINGS"].includes(m.trigger)).map((m) => m.label || "unnamed").join(", ")}) are for tracking only, because delivered value already covers them. To bill them as instalments, choose “Payment milestones” above.
            </p>
          )}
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
          if (quickAdd) pickItem(quickAdd.line, opt.itemId, opt);
        }}
      />

      <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center justify-end gap-2 border-t bg-background/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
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
      <Textarea aria-label={`Line ${i + 1} description`} rows={1} className="max-h-40 min-h-9 text-sm" placeholder="Description" value={l.description ?? ""} onChange={(e) => setLine(i, { description: e.target.value })} />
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

/** Pretty % for labels: "5", "12.5". */
const pctText = (v: string) => String(Number(v) || 0);

/**
 * Discounts & installation for the whole order, in the order they are applied:
 * ① the same discount on every line, ② an extra discount on the total (% or ₹), ③ installation % on what is left.
 */
function OrderCharges({ discAll, setDiscAll, applyDisc, extra, setExtra, extraResult, extraError, orderInstall, setOrderInstall, installAmount, error }: { discAll: string; setDiscAll: (s: string) => void; applyDisc: () => void; extra: ExtraDiscount | null; setExtra: (e: ExtraDiscount | null) => void; extraResult: ExtraDiscountResult; extraError?: string; orderInstall: OrderInstall | null; setOrderInstall: (oi: OrderInstall | null) => void; installAmount: string | null; error?: string }) {
  const base = Number(extraResult.base);
  // Switching between % and ₹ keeps the same discount: 5% of ₹2,00,000 becomes ₹10,000 and back.
  const switchMode = (mode: ExtraDiscount["mode"]) => {
    if (!extra || extra.mode === mode) return;
    const amount = Number(extraResult.amount);
    const value = !(amount > 0) || !(base > 0) ? "" : mode === "AMOUNT" ? amount.toFixed(2).replace(/\.00$/, "") : String(Math.round((amount / base) * 10000) / 100);
    setExtra({ mode, value });
  };
  const step = (n: number, title: string, help: React.ReactNode, control: React.ReactNode) => (
    <div className="flex gap-3">
      <span className="mt-1 flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-muted-foreground">{n}</span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{title}</span>
          {control}
        </div>
        <div className="text-xs text-muted-foreground">{help}</div>
      </div>
    </div>
  );
  return (
    <div className="max-w-lg space-y-3 rounded-xl border bg-card p-3 text-sm" aria-label="Discounts and installation">
      <h3 className="text-sm font-semibold">Discounts &amp; installation</h3>
      {step(
        1,
        "Same discount on every line",
        "Fills the Disc % column of every line. You can still change a single line by hand.",
        <span className="flex items-center gap-1.5">
          <Input aria-label="Discount % on every line" inputMode="decimal" className="h-8 w-20 text-right" placeholder="0" value={discAll} onChange={(e) => setDiscAll(e.target.value)} />
          <span className="text-muted-foreground">%</span>
          <Button type="button" size="sm" variant="outline" onClick={applyDisc}>Set on all lines</Button>
        </span>,
      )}
      {step(
        2,
        "Extra discount on the total",
        extra ? (
          extraError ? <span className="text-destructive">{extraError}</span> : Number(extraResult.amount) > 0 ? (
            <>
              = <b className="text-foreground">{formatINR(extraResult.amount)}</b> off {formatINR(extraResult.base)} (the total after line discounts). It is shared across the lines, so GST and running bills stay correct.
              {extra.mode === "AMOUNT" && Number(extraResult.amount) !== Number(extra.value) && <span className="mt-0.5 block text-amber-700 dark:text-amber-400">This is as close to {formatINR(String(Number(extra.value)))} as possible: line discounts are kept to 2 decimals.</span>}
            </>
          ) : (
            <>Enter a % or a ₹ amount. It comes off the total after line discounts.</>
          )
        ) : (
          <>For a discount on the whole order, e.g. “less 5%” or “less ₹25,000”, given on top of the line discounts.</>
        ),
        extra ? (
          <span className="flex items-center gap-1.5">
            <Input aria-label={extra.mode === "PERCENT" ? "Extra discount %" : "Extra discount ₹"} inputMode="decimal" className="h-8 w-28 text-right" placeholder={extra.mode === "PERCENT" ? "%" : "₹"} value={extra.value} onChange={(e) => setExtra({ ...extra, value: e.target.value })} aria-invalid={!!extraError} autoFocus />
            <span className="inline-flex overflow-hidden rounded-md border" role="group" aria-label="Extra discount in % or ₹">
              {(["PERCENT", "AMOUNT"] as const).map((m) => (
                <button key={m} type="button" aria-pressed={extra.mode === m} onClick={() => switchMode(m)} className={cn("h-8 px-3 text-sm", extra.mode === m ? "bg-primary text-primary-foreground" : "bg-card hover:bg-muted")}>
                  {m === "PERCENT" ? "%" : "₹"}
                </button>
              ))}
            </span>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Remove extra discount" onClick={() => setExtra(null)}><X /></Button>
          </span>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={() => setExtra({ mode: "PERCENT", value: "" })}><Plus /> Add extra discount</Button>
        ),
      )}
      {step(
        3,
        "Installation, testing & commissioning",
        orderInstall && installAmount ? <>= <b className="text-foreground">{formatINR(installAmount)}</b> ({pctText(orderInstall.pct)}% of the total after all discounts). Added as one line on the order.</> : error ? <span className="text-destructive">{error}</span> : "One % on the whole order, worked out from the total after all discounts.",
        orderInstall ? (
          <span className="flex items-center gap-1.5">
            <Input aria-label="Installation % on the order" inputMode="decimal" className="h-8 w-20 text-right" placeholder="%" value={orderInstall.pct} onChange={(e) => setOrderInstall({ ...orderInstall, pct: e.target.value, description: "" })} aria-invalid={!!error} />
            <span className="text-muted-foreground">%</span>
            <select aria-label="Installation GST" className="h-8 rounded-md border bg-card px-2 text-sm" value={n(orderInstall.gstRate) || "18"} onChange={(e) => setOrderInstall({ ...orderInstall, gstRate: e.target.value })}>
              {GST.map((g) => <option key={g} value={g}>GST {g}%</option>)}
            </select>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Remove installation charge" onClick={() => setOrderInstall(null)}><X /></Button>
          </span>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={() => setOrderInstall({ id: null, description: "", pct: "", gstRate: "18", hsnSac: "" })}><Plus /> Add installation %</Button>
        ),
      )}
    </div>
  );
}

/** Part totals and the order build-up: total → less line discounts → less extra discount → after discount → installation. */
function OrderSummary({ lines, taxMode, extra }: { lines: SoLine[]; taxMode: "INTRA" | "INTER"; extra: ExtraDiscount | null }) {
  const rows = lines.map((l) => ({ l, a: safeAmounts(l, taxMode), own: safeAmounts({ ...l, discountPct: l.itemDiscountPct ?? l.discountPct }, taxMode) }));
  const supply = rows.filter((r) => r.l.installBasis !== "ORDER_PERCENT");
  const inst = rows.find((r) => r.l.installBasis === "ORDER_PERCENT");
  const byPart = new Map<string, string>();
  for (const r of supply) {
    const k = (r.l.part ?? "").trim() || "Other";
    byPart.set(k, addMoney(byPart.get(k) ?? "0.00", r.a?.gross ?? "0.00"));
  }
  const gross = addMoney("0.00", ...supply.map((r) => r.a?.gross ?? "0.00"));
  const afterOwn = addMoney("0.00", ...supply.map((r) => r.own?.taxable ?? "0.00"));
  const after = addMoney("0.00", ...supply.map((r) => r.a?.taxable ?? "0.00"));
  const lineDisc = subMoney(gross, afterOwn);
  const extraDisc = subMoney(afterOwn, after);
  const anyDisc = Number(lineDisc) !== 0 || Number(extraDisc) !== 0;
  const hasParts = supply.some((r) => (r.l.part ?? "").trim());
  if (!hasParts && !anyDisc && !inst) return null;
  const row = (label: string, value: string, opts: { strong?: boolean; minus?: boolean } = {}) => (
    <div key={label} className={cn("flex justify-between gap-3", opts.strong && "font-medium")}>
      <span className="text-muted-foreground">{label}</span>
      <span className={cn("tabular-nums", opts.minus && "text-emerald-700 dark:text-emerald-400")}>{opts.minus ? "− " : ""}{formatINR(value)}</span>
    </div>
  );
  return (
    <div className="space-y-1 rounded-xl border bg-card p-3 text-sm">
      {hasParts && [...byPart].map(([k, val]) => row(k, val))}
      {row("Total", gross, { strong: true })}
      {Number(lineDisc) !== 0 && row("Less line discounts", lineDisc, { minus: true })}
      {Number(extraDisc) !== 0 && row(extra?.mode === "PERCENT" ? `Less extra discount (${pctText(extra.value)}%)` : "Less extra discount", extraDisc, { minus: true })}
      {anyDisc && row("Total after discount", after, { strong: true })}
      {inst?.a && row(`Installation @${Number(inst.l.installValue)}%`, inst.a.taxable)}
    </div>
  );
}

function KindSelect({ l, i, setLine }: { l: SoLine; i: number; setLine: (i: number, p: Partial<SoLine>) => void }) {
  const locked = !!(l.floor && Number(l.floor) > 0);
  return (
    <select aria-label={`Line ${i + 1} type`} disabled={locked} className="h-9 shrink-0 rounded-md border bg-card px-2 text-sm" value={choiceOf(l)} onChange={(e) => {
      const k = e.target.value as KindChoice;
      if (k === "SERVICE") setLine(i, { kind: "SERVICE", itemBrandId: null, itemId: null, allowedItemBrandIds: [], install: null });
      else if (k === "MATERIAL") setLine(i, { kind: "MATERIAL", install: null });
      else setLine(i, { kind: "MATERIAL", install: l.install ?? { key: newId(), id: null, basis: "PERCENT", value: "" } });
    }}>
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
