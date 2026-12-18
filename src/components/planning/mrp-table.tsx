"use client";

import { History, ImageOff, MessageSquareQuote, MoreHorizontal, PackageSearch, Pencil, ShoppingCart, SlidersHorizontal, Trash2, Truck, XCircle } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { DocStatusBadge, ToneBadge } from "@/components/commercial/ui";
import { MultiSelect, SingleSelect } from "@/components/forms/combobox";
import { Field } from "@/components/forms/field";
import { IssueToSiteButton, StockBreakdownButton } from "@/components/planning/stock-breakdown";
import { ItemInsightButton } from "@/components/planning/item-insight-panel";
import { QuickAddWarehouseDialog } from "@/components/inventory/quick-add-warehouse";
import { ReserveStockButton, type LocationOpt, type PositionOpt, type ProjectOpt } from "@/components/inventory/location-ui";
import { FormDialog } from "@/components/shared/dialogs";
import { EmptyState } from "@/components/shared/states";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { formatDate, formatQty, PRIORITY_LABELS } from "@/lib/format";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { QuickAddSupplierDialog } from "@/components/parties/quick-add-supplier";
import { addRequirementsFromSalesOrderAction, createPoFromPlanningAction, createRfqFromPlanningAction, saveRequirementAction, setGeneralPurchaseQtyAction, setPlanningAttributesAction, setRequirementStatusAction } from "@/modules/procurement/actions";
import type { MrpRow } from "@/modules/planning/service";

const num = "px-2 py-2 text-right tabular-nums whitespace-nowrap";
const FLAG_LABEL: Record<string, { label: string; tone: "bad" | "warn" }> = { DAMAGED: { label: "Damaged / rejected", tone: "bad" }, BELOW_REORDER: { label: "At / below minimum", tone: "warn" }, DUE_SOON: { label: "Due ≤ 7 days", tone: "warn" }, OVERDUE: { label: "Requirement overdue", tone: "bad" } };
const z = (v: string | null) => (!v || Number(v) === 0 ? <span className="text-muted-foreground/50">—</span> : formatQty(v));
const pos = (v: string | null | undefined) => !!v && Number(v) > 0;
const onOrder = (r: MrpRow) => String(Number(r.poPipeline) + Number(r.openPr) + Number(r.openRfq));

export type Caps = { canManage: boolean; canReserve: boolean; canRaisePr: boolean; canRfq: boolean; canPo: boolean; canTransfer: boolean; canPlanStock: boolean };
export type SupplierOpt = { id: string; name: string; code: string };
type Mode = "project" | "general" | "all";

export function MrpTable({ rows, caps, projects, positions, locations, suppliers, mode, showProject }: { rows: MrpRow[]; caps: Caps; projects: ProjectOpt[]; positions: PositionOpt[]; locations: LocationOpt[]; suppliers: SupplierOpt[]; mode: Mode; showProject: boolean }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [detail, setDetail] = useState(false);
  const [dialog, setDialog] = useState<"po" | "rfq" | null>(null);
  // One row ordered from its "Rates & orders" panel (supplier pre-selected).
  const [focus, setFocus] = useState<{ row: MrpRow; mode: "po" | "rfq"; partyId: string | null } | null>(null);
  const canSelect = caps.canPo || caps.canRfq;
  const orderable = rows.filter((r) => pos(r.toOrder));
  const selectedRows = rows.filter((r) => selected.includes(r.rowKey));
  const general = mode === "general";
  const toggle = (key: string, on: boolean) => setSelected((s) => (on ? [...s, key] : s.filter((x) => x !== key)));
  // Items of ONE project that have warehouse stock this project can use and still need to go to site.
  const projectIds = [...new Set(rows.map((r) => r.project?.id).filter(Boolean))];
  const issueProjectId = mode === "project" && projectIds.length === 1 ? projectIds[0]! : null;
  const issuable = issueProjectId ? rows.filter((r) => r.project && Number(r.reservedStock) + Number(r.availableStock) > 0 && Number(r.requiredQty) - Number(r.issuedQty) > 0).length : 0;

  if (!rows.length)
    return general ? (
      <EmptyState icon={PackageSearch} title="No general stock planned" description="Set a minimum and target stock on an item (Item page → brands), or add a stock purchase quantity, to plan warehouse stock without a project." />
    ) : (
      <EmptyState icon={PackageSearch} title="No material requirements" description="Approved sales orders create requirements automatically from their material lines. You can also add a requirement by hand." />
    );

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {caps.canPo && (
          <Button size="sm" disabled={!selected.length} onClick={() => setDialog("po")}>
            <ShoppingCart /> Purchase order ({selected.length})
          </Button>
        )}
        {caps.canRfq && (
          <Button size="sm" variant="outline" disabled={!selected.length} onClick={() => setDialog("rfq")}>
            <MessageSquareQuote /> Rate enquiry
          </Button>
        )}
        {canSelect && (
          <Button size="sm" variant="ghost" disabled={!orderable.length} onClick={() => setSelected(orderable.map((r) => r.rowKey))}>
            Select all to order ({orderable.length})
          </Button>
        )}
        {selected.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setSelected([])}>
            Clear
          </Button>
        )}
        {/* Project planning: warehouse stock ready for this project's site → one challan for all of it. */}
        {caps.canTransfer && issueProjectId && issuable > 0 && (
          <Button asChild size="sm" variant="outline" className="border-emerald-300 text-emerald-800 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-300 dark:hover:bg-emerald-950/40">
            <Link href={`/projects/${issueProjectId}/issue`}>
              <Truck /> Issue to site ({issuable})
            </Link>
          </Button>
        )}
        <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={detail} onCheckedChange={(v) => setDetail(v === true)} /> More columns
        </label>
      </div>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full min-w-[1050px] text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr>
              {canSelect && <th className="w-8 px-2" />}
              <th className="w-12 px-2" aria-label="Image" />
              <th className="px-2 py-2 text-left font-medium">Item – allowed brands</th>
              {showProject && !general && <th className="px-2 py-2 text-left font-medium">For</th>}
              {general && <th className="px-2 py-2 text-right font-medium" title="Minimum stock (reorder level)">Min</th>}
              {general && <th className="px-2 py-2 text-right font-medium" title="Order-up-to level">Target</th>}
              <th className="px-2 py-2 text-right font-medium">{general ? "Requested" : "Required"}</th>
              {!general && <th className="px-2 py-2 text-right font-medium" title="Received at / sent to site, incl. consumed and delivered">Issued</th>}
              <th className="px-2 py-2 text-right font-medium" title="Warehouse stock not reserved for any project">Available</th>
              <th className="px-2 py-2 text-right font-medium" title={general ? "Warehouse stock reserved for projects" : "Reserved for this project / its Sales Orders (tap for the full breakdown)"}>Reserved</th>
              {!general && <th className="px-2 py-2 text-right font-medium" title="Reserved for OTHER projects: cannot be used here (tap for the breakdown)">Held by others</th>}
              <th className="px-2 py-2 text-right font-medium" title="Approved purchase orders not yet received">Incoming</th>
              <th className="px-2 py-2 text-right font-medium" title="Draft / pending POs, open requisitions and open rate enquiries">On order</th>
              {general && <th className="px-2 py-2 text-right font-medium" title="Reorder suggestion: target − (available + incoming + on order) when at or below the minimum">Suggested</th>}
              {detail && !general && <th className="px-2 py-2 text-right font-medium">At site</th>}
              {detail && !general && <th className="px-2 py-2 text-right font-medium">Consumed</th>}
              {detail && !general && <th className="px-2 py-2 text-right font-medium">Shortage</th>}
              {detail && <th className="px-2 py-2 text-right font-medium">Open RFQ</th>}
              {detail && <th className="px-2 py-2 text-right font-medium">Physical</th>}
              <th className="px-2 py-2 text-right font-medium">To order</th>
              <th className="px-2 py-2 text-left font-medium">Status</th>
              <th className="w-10" />
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((r) => (
              <tr key={r.rowKey} className={cn("align-top", selected.includes(r.rowKey) && "bg-primary/[0.03]")}>
                {canSelect && (
                  <td className="px-2 py-2.5">
                    <Checkbox aria-label={`Select ${r.item.name}`} disabled={!pos(r.toOrder) && !(r.scope === "GENERAL")} checked={selected.includes(r.rowKey)} onCheckedChange={(v) => toggle(r.rowKey, v === true)} />
                  </td>
                )}
                <td className="px-2 py-2">
                  {r.item.image ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={r.item.image} alt="" className="size-10 rounded-md border bg-white object-contain" loading="lazy" />
                  ) : (
                    <span className="flex size-10 items-center justify-center rounded-md border bg-muted/40 text-muted-foreground/60"><ImageOff className="size-4" /></span>
                  )}
                </td>
                <td className="px-2 py-2">
                  <Link href={`/items/${r.item.id}`} className="font-medium hover:text-primary hover:underline">{r.item.name}</Link>
                  <div className="text-xs text-muted-foreground">
                    {r.brand.name} · {r.item.code}
                    {r.preferredSupplier ? ` · ${r.preferredSupplier.name}` : ""}
                  </div>
                  {r.salesOrder && <Link href={`/sales-orders/${r.salesOrder.id}`} className="block text-xs text-primary hover:underline">From sales order {r.salesOrder.number}</Link>}
                  <ItemInsightButton
                    itemBrandId={r.itemBrandId}
                    label={`${r.item.name} — ${r.brand.name}${r.project ? ` · ${r.project.code}` : ""}`}
                    toOrder={r.toOrder}
                    unit={r.item.unit}
                    onOrder={caps.canPo ? (partyId) => setFocus({ row: r, mode: "po", partyId }) : undefined}
                    onRequestRates={caps.canRfq ? () => setFocus({ row: r, mode: "rfq", partyId: null }) : undefined}
                  />
                  {r.project && caps.canTransfer && pos(String(Number(r.reservedStock) + Number(r.availableStock))) && pos(String(Number(r.requiredQty) - Number(r.issuedQty))) && (
                    <div>
                      <IssueToSiteButton itemBrandId={r.itemBrandId} projectId={r.project.id} remaining={String(Math.round((Number(r.requiredQty) - Number(r.issuedQty)) * 1000) / 1000)} unit={r.item.unit} />
                      <span className="ml-1 text-[11px] text-muted-foreground">{formatQty(String(Number(r.reservedStock) + Number(r.availableStock)))} {r.item.unit} in warehouse</span>
                    </div>
                  )}
                  {r.flags.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {r.flags.map((f) => <ToneBadge key={f} tone={FLAG_LABEL[f]!.tone} className="px-1.5 py-0 text-[10px]">{FLAG_LABEL[f]!.label}</ToneBadge>)}
                    </div>
                  )}
                </td>
                {showProject && !general && (
                  <td className="px-2 py-2 font-mono text-xs">
                    {r.project ? <Link href={`/projects/${r.project.id}?tab=planning`} className="hover:underline">{r.project.code}</Link> : <span className="font-sans text-muted-foreground">General stock</span>}
                  </td>
                )}
                {general && <td className={num}>{z(r.minStock)}</td>}
                {general && <td className={num}>{z(r.targetStock)}</td>}
                <td className={num}>
                  {general ? z(r.manualQty) : <>{formatQty(r.requiredQty)} <span className="text-xs text-muted-foreground">{r.item.unit}</span></>}
                  {!general && <div className="text-xs text-muted-foreground">{r.scope === "GENERAL" ? "general stock" : r.requiredBy ? `by ${formatDate(r.requiredBy)}` : "no date"}</div>}
                </td>
                {!general && <td className={num}>{z(r.issuedQty)}</td>}
                <td className={num}>{z(r.availableStock)}</td>
                <td className={num}><StockBreakdownButton itemBrandId={r.itemBrandId} projectId={r.project?.id ?? null} value={z(r.reservedStock)} /></td>
                {!general && <td className={num}><StockBreakdownButton itemBrandId={r.itemBrandId} projectId={r.project?.id ?? null} value={z(r.reservedForOthers)} /></td>}
                <td className={num}>
                  {z(r.incoming)}
                  {r.expectedDate && <div className={cn("text-xs", r.status === "DELAYED" ? "text-rose-700 dark:text-rose-300" : "text-muted-foreground")}>exp {formatDate(r.expectedDate)}</div>}
                </td>
                <td className={num}>{z(onOrder(r))}</td>
                {general && <td className={num}>{z(r.suggestedQty)}</td>}
                {detail && !general && <td className={num}>{z(r.siteStock)}</td>}
                {detail && !general && <td className={num}>{z(r.consumed)}</td>}
                {detail && !general && <td className={cn(num, pos(r.shortage) && "text-rose-700 dark:text-rose-300")}>{z(r.shortage)}</td>}
                {detail && <td className={num}>{z(r.openRfq)}</td>}
                {detail && <td className={num}>{z(r.totalPhysical)}</td>}
                <td className={cn(num, pos(r.toOrder) && "font-semibold")}>
                  {z(r.toOrder)}
                  {r.estimatedCost && <div className="text-xs font-normal text-muted-foreground">≈ {formatINR(r.estimatedCost)}</div>}
                </td>
                <td className="px-2 py-2">
                  <DocStatusBadge status={r.status} />
                  <div className="mt-1 text-[11px] text-muted-foreground">{PRIORITY_LABELS[r.urgency] ?? r.urgency} urgency</div>
                </td>
                <td className="px-1 py-2">
                  <RowMenu r={r} caps={caps} projects={projects} positions={positions} locations={locations} suppliers={suppliers} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        {general
          ? "General stock: suggested = target − (available + incoming + on order) once stock is at or below the minimum. To order = the larger of the suggestion and the requested quantity still open, so nothing already on order is asked for twice."
          : "To order = required − issued − reserved − incoming − on order (POs, requisitions, rate enquiries) − free warehouse stock. Each order line stays linked to its requirement, so a combined order for several projects and general stock never orders the same need twice."}
      </p>
      {dialog && <OrderDialog mode={dialog} rows={selectedRows} suppliers={suppliers} locations={locations} onClose={(done) => { setDialog(null); if (done) setSelected([]); }} />}
      {focus && <OrderDialog mode={focus.mode} rows={[focus.row]} suppliers={suppliers} locations={locations} presetPartyId={focus.partyId} onClose={() => setFocus(null)} />}
    </div>
  );
}

function RowMenu({ r, caps, projects, positions, locations, suppliers }: { r: MrpRow; caps: Caps; projects: ProjectOpt[]; positions: PositionOpt[]; locations: LocationOpt[]; suppliers: SupplierOpt[] }) {
  const router = useRouter();
  const [edit, setEdit] = useState<"req" | "levels" | "qty" | null>(null);
  const project = r.project;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${r.item.name}`}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          {project && caps.canTransfer && pos(r.freeStock) && (
            <DropdownMenuItem asChild>
              <Link href={`/challans/new?type=ISSUE_TO_SITE&projectId=${project.id}&itemBrandId=${r.itemBrandId}&qty=${pos(r.canReserveNow) ? r.canReserveNow : r.freeStock}`}>
                <Truck /> Issue available stock to site
              </Link>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem asChild>
            <Link href={`/purchase-orders?${project ? `projectId=${project.id}&` : ""}q=${encodeURIComponent(r.item.name)}&pending=1`}>
              <Truck /> View related deliveries
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link href={`/stock?tab=ledger&itemId=${r.item.id}&brandId=${r.brand.id}`}>
              <History /> View stock ledger
            </Link>
          </DropdownMenuItem>
          {r.scope === "GENERAL" && caps.canManage && (
            <DropdownMenuItem onSelect={() => setEdit("qty")}>
              <Pencil /> Set purchase quantity
            </DropdownMenuItem>
          )}
          {r.scope === "GENERAL" && caps.canPlanStock && (
            <DropdownMenuItem onSelect={() => setEdit("levels")}>
              <SlidersHorizontal /> Minimum / target stock
            </DropdownMenuItem>
          )}
          {caps.canManage && r.requirementId && (
            <DropdownMenuItem
              onSelect={async () => {
                const res = await callAction(setRequirementStatusAction, r.requirementId!, r.reqStatus === "OPEN" ? "CLOSED" : "OPEN");
                if (!res.ok) toast.error(res.error);
                else {
                  toast.success(r.reqStatus === "OPEN" ? "Requirement closed." : "Requirement reopened.");
                  router.refresh();
                }
              }}
            >
              <XCircle /> {r.reqStatus === "OPEN" ? "Close requirement" : "Reopen requirement"}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {project && caps.canReserve && pos(r.canReserveNow) && (
        <div className="mt-1">
          <ReserveStockButton projects={projects} positions={positions} locations={locations} presetProjectId={project.id} presetItemBrandId={r.itemBrandId} label={`Reserve ${formatQty(r.canReserveNow)}`} variant="ghost" />
        </div>
      )}
      {edit === "req" && project && <RequirementDialog open onOpenChange={(o) => !o && setEdit(null)} projects={projects} positions={positions} initial={{ projectId: project.id, itemBrandId: r.itemBrandId, requiredQty: r.requiredQty, requiredBy: r.requiredBy?.slice(0, 10) ?? "", priority: r.priority, notes: r.notes ?? "" }} />}
      {edit === "qty" && <RequirementDialog open onOpenChange={(o) => !o && setEdit(null)} projects={projects} positions={positions} allowGeneral initial={{ projectId: null, general: true, itemBrandId: r.itemBrandId, requiredQty: r.manualLeft ?? "", notes: r.notes ?? "" }} />}
      {edit === "levels" && <LevelsDialog r={r} suppliers={suppliers} onClose={() => setEdit(null)} />}
    </>
  );
}

// ─────────────────────────── Order dialog (PO / RFQ from selected lines) ───────────────────────────

/** `supplierIds`: rate enquiries only — who is asked for this item. Items with the same suppliers share one enquiry. */
type OrderLine = { key: string; rowKey: string; requirementId: string | null; itemBrandId: string; brands: { itemBrandId: string; name: string }[]; itemName: string; label: string; sub: string; unit: string; max: string | null; quantity: string; rate: string; included: boolean; supplierIds: string[] };
/** "Item — brand" for the brand chosen on the line. */
const lineLabel = (itemName: string, brands: { itemBrandId: string; name: string }[], itemBrandId: string) => `${itemName} — ${brands.find((b) => b.itemBrandId === itemBrandId)?.name ?? ""}`;

export function OrderDialog({ mode, rows, suppliers, locations = [], presetPartyId = null, onClose }: { mode: "po" | "rfq"; rows: MrpRow[]; suppliers: SupplierOpt[]; locations?: LocationOpt[]; presetPartyId?: string | null; onClose: (done: boolean) => void }) {
  const router = useRouter();
  const preferred = [...new Set(rows.map((r) => r.preferredSupplier?.id).filter(Boolean) as string[])];
  const [lines, setLines] = useState<OrderLine[]>(
    rows.map((r) => ({
      key: r.rowKey,
      rowKey: r.rowKey,
      requirementId: r.requirementId,
      // Several allowed brands: the user picks which one to buy (and may split the quantity across brands).
      itemBrandId: r.itemBrandIds[0] ?? r.itemBrandId,
      brands: r.brands.map((b) => ({ itemBrandId: b.itemBrandId, name: b.name })),
      itemName: r.item.name,
      label: lineLabel(r.item.name, r.brands, r.itemBrandIds[0] ?? r.itemBrandId),
      sub: r.project ? r.project.code : "General stock",
      unit: r.item.unit,
      // Project lines: no more than the Sales Order still needs ("to order" — the same limit the server applies).
      max: r.project ? r.toOrder : r.maxOrderQty,
      quantity: pos(r.toOrder) ? r.toOrder : "",
      rate: r.lastPurchaseRate ? String(Number(r.lastPurchaseRate)) : "",
      included: true,
      supplierIds: preferred,
    })),
  );
  const [partyId, setPartyId] = useState<string | null>(presetPartyId ?? (preferred.length === 1 ? preferred[0]! : null));
  const [supplierIds, setSupplierIds] = useState<string[]>(preferred);
  const [date, setDate] = useState("");
  const [locationId, setLocationId] = useState<string | null>(null);
  const [neededBy, setNeededBy] = useState("");
  const [terms, setTerms] = useState({ paymentTerms: "", freightTerms: "", taxTerms: "" });
  const [showTerms, setShowTerms] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [createdAny, setCreatedAny] = useState(false);
  const rowOf = (l: OrderLine) => rows.find((r) => r.rowKey === l.rowKey)!;
  const chosenRows = [...new Set(mode === "po" ? lines.filter((l) => l.included).map(rowOf) : rows)];
  const projects = [...new Set(chosenRows.map((r) => r.project?.code ?? "General stock"))];
  const combined = projects.length > 1 || chosenRows.some((r) => !r.project);
  // A single-project order may go to that project's site store or a warehouse; combined / general orders go to a warehouse.
  const orderProjectId = !combined ? chosenRows[0]?.project?.id ?? null : null;
  const [newWarehouses, setNewWarehouses] = useState<LocationOpt[]>([]);
  const [addWarehouse, setAddWarehouse] = useState<string | null>(null);
  const locOptions = [...locations, ...newWarehouses.filter((w) => !locations.some((l) => l.id === w.id))].filter((l) => l.status === "ACTIVE" && (l.type === "WAREHOUSE" || (l.type === "SITE" && l.projectId === orderProjectId)));
  const activeLines = lines.filter((l) => Number(l.quantity) > 0 && (mode !== "po" || l.included));
  // Lines of one requirement (split across brands) share its limit.
  const othersOf = (l: OrderLine) => activeLines.filter((x) => x.rowKey === l.rowKey && x.key !== l.key).reduce((a, x) => a + Number(x.quantity || 0), 0);
  const roomFor = (l: OrderLine) => (l.max === null ? null : Math.max(0, Math.round((Number(l.max) - othersOf(l)) * 1000) / 1000));
  const over = (l: OrderLine) => l.max !== null && Number(l.quantity) + othersOf(l) > Number(l.max);
  const splitBrand = (i: number) => {
    const l = lines[i]!;
    const used = new Set(lines.filter((x) => x.rowKey === l.rowKey).map((x) => x.itemBrandId));
    const next = l.brands.find((b) => !used.has(b.itemBrandId));
    if (!next) return;
    // The new brand line starts with what is still left after the lines already there (often 0: lower the first, then type here).
    const taken = lines.filter((x) => x.rowKey === l.rowKey).reduce((a, x) => a + Number(x.quantity || 0), 0);
    const left = l.max === null ? 0 : Math.max(0, Math.round((Number(l.max) - taken) * 1000) / 1000);
    setLines((ls) => [...ls.slice(0, i + 1), { ...l, key: `${l.rowKey}|${next.itemBrandId}`, itemBrandId: next.itemBrandId, label: lineLabel(l.itemName, l.brands, next.itemBrandId), quantity: left > 0 ? String(left) : "" }, ...ls.slice(i + 1)]);
  };
  const anyOver = activeLines.some(over);
  const set = (i: number, p: Partial<OrderLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l)));
  // Suppliers added from this dialog join the list at once; `addFor` = where the new supplier goes ("all" or a line key).
  const [newSuppliers, setNewSuppliers] = useState<SupplierOpt[]>([]);
  const [addSupplier, setAddSupplier] = useState<{ name: string; addFor: string } | null>(null);
  // The page may refresh and already include a just-added supplier: keep one entry per id.
  const supplierOptions = [...new Map([...suppliers, ...newSuppliers].map((s) => [s.id, s])).values()].map((s) => ({ value: s.id, label: s.name, hint: preferred.includes(s.id) ? "preferred" : s.code || "new" }));
  const onSupplierAdded = (s: SupplierOpt) => {
    setNewSuppliers((x) => [...x, s]);
    const target = addSupplier?.addFor;
    if (mode === "po") return setPartyId(s.id);
    if (target === "all") {
      const ids = [...supplierIds, s.id];
      setSupplierIds(ids);
      setLines((ls) => ls.map((l) => ({ ...l, supplierIds: [...new Set([...l.supplierIds, s.id])] })));
    } else setLines((ls) => ls.map((l) => (l.key === target ? { ...l, supplierIds: [...l.supplierIds, s.id] } : l)));
  };

  /** Items grouped by their (same) set of suppliers → one enquiry per group. */
  const rfqGroups = (() => {
    const m = new Map<string, { supplierIds: string[]; lines: OrderLine[] }>();
    for (const l of activeLines) {
      const ids = [...new Set(l.supplierIds)].sort();
      const k = ids.join(",");
      if (!m.has(k)) m.set(k, { supplierIds: ids, lines: [] });
      m.get(k)!.lines.push(l);
    }
    return [...m.values()];
  })();
  const rfqMissing = mode === "rfq" && activeLines.some((l) => !l.supplierIds.length);

  async function submitRfqs() {
    if (anyOver || rfqMissing) return;
    setBusy(true);
    setErrors({});
    const made: { id: string; number: string }[] = [];
    const done = new Set<string>();
    for (const g of rfqGroups) {
      const res = await callAction(createRfqFromPlanningAction, { supplierIds: g.supplierIds, responseDue: date, requiredBy: neededBy, deliveryLocationId: locationId, ...terms, lines: g.lines.map((l) => ({ requirementId: l.requirementId, itemBrandId: l.itemBrandId, quantity: l.quantity, rate: null })) });
      if (!res.ok) {
        // Keep what is not created yet so it can be fixed and sent again.
        setBusy(false);
        setLines((ls) => ls.filter((l) => !done.has(l.key)));
        if (made.length) {
          setCreatedAny(true);
          router.refresh();
        }
        toast.error(`${g.lines.map((l) => l.label).join(", ")}: ${res.error}${made.length ? ` (${made.map((x) => x.number).join(", ")} already created)` : ""}`);
        return;
      }
      made.push(res.data);
      for (const l of g.lines) done.add(l.key);
    }
    setBusy(false);
    toast.success(made.length === 1 ? `Rate enquiry ${made[0]!.number} created — share it with the suppliers.` : `${made.length} rate enquiries created (${made.map((x) => x.number).join(", ")}) — share each with its suppliers.`);
    onClose(true);
    router.push(made.length === 1 && !createdAny ? `/rate-enquiries/${made[0]!.id}` : `/rate-enquiries${orderProjectId ? `?projectId=${orderProjectId}` : ""}`);
  }

  async function submit() {
    if (anyOver) return;
    if (mode === "rfq") return submitRfqs();
    setBusy(true);
    const payloadLines = activeLines.map((l) => ({ requirementId: l.requirementId, itemBrandId: l.itemBrandId, quantity: l.quantity, rate: l.rate }));
    const res = await callAction(createPoFromPlanningAction, { partyId, expectedDate: date, deliveryLocationId: locationId, lines: payloadLines });
    setBusy(false);
    if (!res.ok) {
      setErrors(res.fieldErrors ?? {});
      toast.error(res.error);
      return;
    }
    toast.success(`Draft purchase order ${res.data.number} created — check or edit it, then Finalize.`);
    // One PO per supplier: keep the remaining items so the next supplier's PO can be made straight away.
    const done = new Set(activeLines.map((l) => l.key));
    const left = lines.filter((l) => !done.has(l.key)).map((l) => ({ ...l, included: false }));
    if (left.length) {
      setLines(left);
      setPartyId(null);
      setErrors({});
      setCreatedAny(true);
      toast.info(`${left.length} item${left.length === 1 ? "" : "s"} still to order — tick the items for the next supplier.`);
      router.refresh();
      return;
    }
    onClose(true);
    router.push(createdAny ? "/purchase-orders" : `/purchase-orders/${res.data.id}`);
  }

  return (
    <FormDialog open onOpenChange={(o) => !o && onClose(createdAny)} title={mode === "po" ? "Create purchase order" : "Create rate enquiry"} description={!projects.length ? "Tick the items for this purchase order." : combined ? `Combined for ${projects.join(", ")} — each line stays allocated to its project or general stock.` : `For ${projects[0]}.`}>
      {() => (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <Field id="pl-loc" label="Receive material at" error={errors.deliveryLocationId} help={`${orderProjectId ? "Leave empty for the project's site store" : "Leave empty for the main warehouse"}. Type a new name to add a warehouse.`}>
            <SingleSelect
              id="pl-loc"
              options={locOptions.map((l) => ({ value: l.id, label: l.name, hint: l.type === "SITE" ? "Project site store" : "Warehouse" }))}
              value={locationId}
              onChange={setLocationId}
              placeholder={orderProjectId ? "Project site store" : "Main warehouse"}
              searchPlaceholder="Search or add a warehouse…"
              onCreate={(name) => setAddWarehouse(name)}
              createLabel="Add new warehouse"
            />
          </Field>
          {mode === "po" ? (
            <Field id="pl-party" label="Supplier" required error={errors.partyId} help="One PO goes to one supplier. Tick only that supplier's items below; the rest stay here for the next PO.">
              <SingleSelect id="pl-party" options={supplierOptions} value={partyId} onChange={setPartyId} placeholder="Select supplier" searchPlaceholder="Search or add a supplier…" onCreate={(name) => setAddSupplier({ name, addFor: "po" })} createLabel="Add new supplier" invalid={!!errors.partyId} />
            </Field>
          ) : (
            <Field id="pl-sup" label="Suppliers for all items" error={errors.supplierIds} help="Sets the suppliers on every item below. To ask different suppliers for different items, change them on each item — a separate enquiry is made for each group, all under this project.">
              <MultiSelect
                id="pl-sup"
                options={supplierOptions}
                value={supplierIds}
                onChange={(ids) => {
                  setSupplierIds(ids);
                  setLines((ls) => ls.map((l) => ({ ...l, supplierIds: ids })));
                }}
                placeholder="Select suppliers"
                searchPlaceholder="Search or add a supplier…"
                onCreate={(name) => setAddSupplier({ name, addFor: "all" })}
                createLabel="Add new supplier"
                invalid={!!errors.supplierIds}
              />
            </Field>
          )}
          <div className="max-h-[45vh] space-y-2 overflow-y-auto">
            {lines.map((l, i) => (
              <div key={l.key} className={cn("grid grid-cols-[1fr_7rem] gap-2 rounded-lg border p-2", mode === "po" ? "sm:grid-cols-[auto_1fr_7rem_8rem]" : "sm:grid-cols-[1fr_7rem]", mode === "po" && !l.included && "opacity-50")}>
                {mode === "po" && <input type="checkbox" aria-label={`Include ${l.label} in this PO`} className="mt-1 size-4 accent-primary" checked={l.included} onChange={(e) => set(i, { included: e.target.checked })} />}
                <div className="min-w-0 text-sm">
                  <div className="flex items-start justify-between gap-2">
                    <div className="line-clamp-2 font-medium break-words" title={l.label}>{l.label}</div>
                    {lines.length > 1 && (
                      <Button type="button" variant="ghost" size="icon-sm" className="-mt-1 shrink-0" aria-label={`Remove ${l.label}`} title="Remove from this order" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                        <Trash2 />
                      </Button>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">{l.sub}{l.max !== null ? ` · max ${formatQty(l.max)} ${l.unit}${lines.filter((x) => x.rowKey === l.rowKey).length > 1 ? " for all brands together" : ""}` : ""}</div>
                  {l.brands.length > 1 && (
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                      <label className="flex items-center gap-1 text-muted-foreground">
                        Brand
                        <select aria-label={`Brand for ${l.itemName}`} className="h-7 rounded-md border bg-card px-1.5 text-xs text-foreground" value={l.itemBrandId} onChange={(e) => set(i, { itemBrandId: e.target.value, label: lineLabel(l.itemName, l.brands, e.target.value) })}>
                          {l.brands.map((b) => <option key={b.itemBrandId} value={b.itemBrandId} disabled={b.itemBrandId !== l.itemBrandId && lines.some((x) => x.rowKey === l.rowKey && x.itemBrandId === b.itemBrandId)}>{b.name}</option>)}
                        </select>
                      </label>
                      {lines.filter((x) => x.rowKey === l.rowKey).length < l.brands.length && (
                        <button type="button" className="text-primary hover:underline" onClick={() => splitBrand(i)}>+ Split across brands</button>
                      )}
                    </div>
                  )}
                  {errors[`lines.${i}.itemBrandId`] && <p className="text-xs text-destructive">{errors[`lines.${i}.itemBrandId`]}</p>}
                  {over(l) && lines.filter((x) => x.rowKey === l.rowKey).length > 1 ? <p className="text-xs text-destructive">All brands together can be at most {formatQty(l.max!)} {l.unit}. Lower one of them.</p> : over(l) ? <p className="text-xs text-destructive">Cannot exceed {formatQty(l.max!)} {l.unit} — a project can only buy what its sales order still needs. Buy extra for the warehouse or office on a separate PO.</p> : (errors[`lines.${i}.quantity`] || errors[`lines.${i}.rate`]) && <p className="text-xs text-destructive">{errors[`lines.${i}.quantity`] ?? errors[`lines.${i}.rate`]}</p>}
                </div>
                <Input aria-label={`Quantity for ${l.label}`} inputMode="decimal" className="text-right" placeholder={`Qty (${l.unit})`} value={l.quantity}
                  onChange={(e) => {
                    const q = e.target.value;
                    const room = roomFor(l);
                    set(i, { quantity: room !== null && q !== "" && Number(q) > room ? String(room) : q });
                  }}
                />
                {mode === "po" && <Input aria-label={`Rate for ${l.label}`} inputMode="decimal" className="col-span-2 text-right sm:col-span-1" placeholder="Rate ₹" value={l.rate} onChange={(e) => set(i, { rate: e.target.value })} />}
                {mode === "rfq" && (
                  <div className="col-span-2 sm:col-span-2">
                    <MultiSelect ariaLabel={`Suppliers for ${l.label}`} options={supplierOptions} value={l.supplierIds} onChange={(ids) => set(i, { supplierIds: ids })} placeholder="Ask which suppliers?" searchPlaceholder="Search or add a supplier…" onCreate={(name) => setAddSupplier({ name, addFor: l.key })} createLabel="Add new supplier" invalid={Number(l.quantity) > 0 && !l.supplierIds.length} />
                  </div>
                )}
              </div>
            ))}
          </div>
          {errors.lines && <p className="text-xs text-destructive">{errors.lines}</p>}
          {mode === "rfq" && activeLines.length > 0 && (
            <p className={cn("text-xs", rfqMissing ? "text-destructive" : "text-muted-foreground")}>
              {rfqMissing ? "Choose suppliers for every item (or clear its quantity to leave it out)." : rfqGroups.length === 1 ? "One enquiry will be created." : `${rfqGroups.length} separate enquiries will be created — items with the same suppliers go together.`}
            </p>
          )}
          <Field id="pl-date" label={mode === "po" ? "Expected delivery" : "Quotes due by"} help={mode === "po" ? "Defaults to the earliest required-by date, or today if that has passed." : undefined}>
            <Input id="pl-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          {mode === "rfq" && (
            <Field id="pl-needed" label="Material needed at site by" help="Defaults to the earliest required-by date of these items.">
              <Input id="pl-needed" type="date" value={neededBy} onChange={(e) => setNeededBy(e.target.value)} />
            </Field>
          )}
          {mode === "rfq" &&
            (!showTerms ? (
              <Button type="button" variant="link" className="h-auto px-0" onClick={() => setShowTerms(true)}>
                + Add terms (payment, freight, tax)
              </Button>
            ) : (
              <div className="grid gap-3 sm:grid-cols-3">
                <Field id="pl-pay" label="Payment terms">
                  <Input id="pl-pay" placeholder="e.g. 30 days from receipt" value={terms.paymentTerms} onChange={(e) => setTerms({ ...terms, paymentTerms: e.target.value })} />
                </Field>
                <Field id="pl-freight" label="Freight terms">
                  <Input id="pl-freight" placeholder="e.g. Delivered to site" value={terms.freightTerms} onChange={(e) => setTerms({ ...terms, freightTerms: e.target.value })} />
                </Field>
                <Field id="pl-tax" label="Tax terms">
                  <Input id="pl-tax" placeholder="e.g. GST extra" value={terms.taxTerms} onChange={(e) => setTerms({ ...terms, taxTerms: e.target.value })} />
                </Field>
              </div>
            ))}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onClose(createdAny)}>{createdAny ? "Done" : "Cancel"}</Button>
            {mode === "po" ? (
              <>
                <Button type="submit" disabled={busy || anyOver || !partyId || !activeLines.length} title="Creates a draft PO — check or edit it, then Finalize it on the PO page.">Create draft PO</Button>
              </>
            ) : (
              <Button type="submit" disabled={busy || rfqMissing || !activeLines.length}>{rfqGroups.length > 1 ? `Create ${rfqGroups.length} enquiries` : "Create enquiry"}</Button>
            )}
          </div>
          <QuickAddWarehouseDialog
            open={addWarehouse !== null}
            onOpenChange={(o) => !o && setAddWarehouse(null)}
            initialName={addWarehouse ?? ""}
            onAdded={(w) => {
              setNewWarehouses((x) => [...x, w]);
              setLocationId(w.id);
            }}
          />
          <QuickAddSupplierDialog open={!!addSupplier} onOpenChange={(o) => !o && setAddSupplier(null)} initialName={addSupplier?.name ?? ""} onAdded={onSupplierAdded} />
        </form>
      )}
    </FormDialog>
  );
}

/**
 * "Request rates" / "Purchase order" buttons for a fixed set of planning rows — used on the sales
 * order page so material can be ordered straight from the order (items, brands, quantities and
 * project carried forward; allocations kept).
 */
export function PlanOrderButtons({ rows, suppliers, locations, canPo, canRfq }: { rows: MrpRow[]; suppliers: SupplierOpt[]; locations?: LocationOpt[]; canPo: boolean; canRfq: boolean }) {
  const [dialog, setDialog] = useState<"po" | "rfq" | null>(null);
  if (!rows.length) return null;
  return (
    <>
      {canRfq && (
        <Button size="sm" variant="outline" onClick={() => setDialog("rfq")} title="Ask suppliers for rates for the material still to order">
          <MessageSquareQuote /> Request rates
        </Button>
      )}
      {canPo && (
        <Button size="sm" variant="outline" onClick={() => setDialog("po")} title="Order the material still to order directly, without a rate enquiry">
          <ShoppingCart /> Purchase order
        </Button>
      )}
      {dialog && <OrderDialog mode={dialog} rows={rows} suppliers={suppliers} locations={locations} onClose={() => setDialog(null)} />}
    </>
  );
}

// ─────────────────────────── General stock levels ───────────────────────────

function LevelsDialog({ r, suppliers, onClose }: { r: MrpRow; suppliers: SupplierOpt[]; onClose: () => void }) {
  const router = useRouter();
  const [v, setV] = useState({ reorderLevel: r.minStock ?? "", targetStock: r.targetStock ?? "", preferredSupplierId: r.preferredSupplier?.id ?? null });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  return (
    <FormDialog open onOpenChange={(o) => !o && onClose()} title="Minimum and target stock" description={`${r.item.name} — ${r.brand.name}. When warehouse stock (plus what is on order) falls to the minimum, planning suggests ordering back up to the target.`}>
      {() => (
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            const res = await callAction(setPlanningAttributesAction, r.itemBrandId, v);
            setBusy(false);
            if (!res.ok) {
              setErrors(res.fieldErrors ?? {});
              toast.error(res.error);
              return;
            }
            toast.success("Stock levels saved.");
            onClose();
            router.refresh();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="lv-min" label={`Minimum stock (${r.item.unit})`} error={errors.reorderLevel} help="Leave empty to stop monitoring.">
              <Input id="lv-min" inputMode="decimal" value={v.reorderLevel} onChange={(e) => setV({ ...v, reorderLevel: e.target.value })} />
            </Field>
            <Field id="lv-target" label={`Target stock (${r.item.unit})`} error={errors.targetStock} help="Order up to this level.">
              <Input id="lv-target" inputMode="decimal" value={v.targetStock} onChange={(e) => setV({ ...v, targetStock: e.target.value })} />
            </Field>
          </div>
          <Field id="lv-sup" label="Preferred supplier" error={errors.preferredSupplierId}>
            <SingleSelect id="lv-sup" options={suppliers.map((s) => ({ value: s.id, label: s.name, hint: s.code }))} value={v.preferredSupplierId} onChange={(x) => setV({ ...v, preferredSupplierId: x })} placeholder="None" />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>Save</Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}

export function AddFromSalesOrderButton({ projectId }: { projectId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      title="Adds this project's sales order items to its requirements and reopens closed ones"
      onClick={async () => {
        setBusy(true);
        const res = await callAction(addRequirementsFromSalesOrderAction, projectId);
        setBusy(false);
        if (!res.ok) return void toast.error(res.error);
        toast.success("Requirements updated from the sales order.");
        router.refresh();
      }}
    >
      Add sales order items
    </Button>
  );
}

// ─────────────────────────── Requirement / stock purchase dialog ───────────────────────────

type ReqInitial = { projectId: string | null; general: boolean; itemBrandId: string | null; requiredQty: string; requiredBy: string; priority: string; notes: string };

export function RequirementDialog({ projects, positions, initial, open, onOpenChange, trigger, allowGeneral = false }: { projects: ProjectOpt[]; positions: PositionOpt[]; initial?: Partial<ReqInitial>; open?: boolean; onOpenChange?: (o: boolean) => void; trigger?: React.ReactNode; allowGeneral?: boolean }) {
  const general = !!initial?.general;
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title={general ? "General stock purchase" : initial?.itemBrandId ? "Edit material requirement" : "Add material requirement"} description={general ? "Quantity still to buy for the warehouse (no project). What is already on order is not asked for again." : "One line per item and brand for the project. Saving the same item–brand again updates it."} trigger={trigger}>
      {(close) => <RequirementForm projects={projects} positions={positions} initial={initial} onDone={close} allowGeneral={allowGeneral} />}
    </FormDialog>
  );
}

const GENERAL = "__general__";

function RequirementForm({ projects, positions, initial, onDone, allowGeneral }: { projects: ProjectOpt[]; positions: PositionOpt[]; initial?: Partial<ReqInitial>; onDone: () => void; allowGeneral: boolean }) {
  const router = useRouter();
  const [v, setV] = useState<ReqInitial>({ projectId: null, general: false, itemBrandId: null, requiredQty: "", requiredBy: "", priority: "MEDIUM", notes: "", ...initial });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const unit = positions.find((p) => p.id === v.itemBrandId)?.unit;
  const lockedTarget = !!initial?.projectId || (!!initial?.general && !!initial?.itemBrandId);
  const projectOptions = [...(allowGeneral ? [{ value: GENERAL, label: "General stock (no project)", hint: "warehouse" }] : []), ...projects.map((p) => ({ value: p.id, label: p.name, hint: p.code }))];
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const res = v.general ? await callAction(setGeneralPurchaseQtyAction, { itemBrandId: v.itemBrandId, quantity: v.requiredQty, notes: v.notes }) : await callAction(saveRequirementAction, v);
        setBusy(false);
        if (!res.ok) {
          setErrors(res.fieldErrors ?? {});
          toast.error(res.error);
          return;
        }
        toast.success(v.general ? "Stock purchase quantity saved." : "Requirement saved.");
        onDone();
        router.refresh();
      }}
    >
      <Field id="rq-project" label="For" required error={errors.projectId}>
        <SingleSelect id="rq-project" options={projectOptions} value={v.general ? GENERAL : v.projectId} onChange={(x) => setV({ ...v, general: x === GENERAL, projectId: x === GENERAL ? null : x })} disabled={lockedTarget} allowClear={false} placeholder="Select project or general stock" />
      </Field>
      <Field id="rq-ib" label="Item – brand" required error={errors.itemBrandId} help="Each brand is planned separately. Add new brands to an item from the item page.">
        <SingleSelect id="rq-ib" options={positions.map((p) => ({ value: p.id, label: `${p.itemName} — ${p.brandName}`, hint: p.itemCode }))} value={v.itemBrandId} onChange={(x) => setV({ ...v, itemBrandId: x })} disabled={!!initial?.itemBrandId} allowClear={false} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field id="rq-qty" label={`${v.general ? "Still to buy" : "Required qty"}${unit ? ` (${unit})` : ""}`} required error={errors.requiredQty ?? errors.quantity}>
          <Input id="rq-qty" inputMode="decimal" value={v.requiredQty} onChange={(e) => setV({ ...v, requiredQty: e.target.value })} />
        </Field>
        {!v.general && (
          <>
            <Field id="rq-date" label="Required by" error={errors.requiredBy}>
              <Input id="rq-date" type="date" value={v.requiredBy} onChange={(e) => setV({ ...v, requiredBy: e.target.value })} />
            </Field>
            <Field id="rq-pri" label="Priority">
              <Select value={v.priority} onValueChange={(x) => setV({ ...v, priority: x })}>
                <SelectTrigger id="rq-pri" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PRIORITY_LABELS).map(([k, l]) => (
                    <SelectItem key={k} value={k}>{l}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </>
        )}
      </div>
      <Field id="rq-notes" label="Notes" error={errors.notes}>
        <Textarea id="rq-notes" rows={2} value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} />
      </Field>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onDone}>Cancel</Button>
        <Button type="submit" disabled={busy}>Save</Button>
      </div>
    </form>
  );
}
