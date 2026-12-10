"use client";

import { Loader2, Truck } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { callAction } from "@/lib/call-action";
import { formatQty } from "@/lib/format";
import { stockBreakdownAction } from "@/modules/planning/breakdown-actions";

type Breakdown = Awaited<ReturnType<typeof stockBreakdownAction>> extends infer R ? (R extends { ok: true; data: infer D } ? D : never) : never;

/** The reserved figure of a planning row; opens where the warehouse stock stands: this project vs other projects. */
export function StockBreakdownButton({ itemBrandId, projectId, value }: { itemBrandId: string; projectId: string | null; value: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Breakdown | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function show() {
    setOpen(true);
    setData(null);
    setError(null);
    const res = await callAction(stockBreakdownAction, itemBrandId, projectId);
    if (res.ok) setData(res.data as Breakdown);
    else setError(res.error);
  }
  return (
    <>
      <Button type="button" variant="link" size="sm" className="h-auto p-0 tabular-nums" onClick={show} aria-label="Show stock reservation breakdown">
        {value}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Stock reservation breakdown</DialogTitle>
            <DialogDescription>{data?.item ?? "Loading…"} — main warehouse stock</DialogDescription>
          </DialogHeader>
          {error && <p className="text-sm text-destructive">{error}</p>}
          {!data && !error && <Loader2 className="mx-auto my-6 animate-spin" />}
          {data && (
            <div className="space-y-3 text-sm">
              <dl className="grid grid-cols-2 gap-2">
                <div className="rounded-lg border p-2"><dt className="text-xs text-muted-foreground">Warehouse on hand</dt><dd className="font-semibold tabular-nums">{formatQty(data.warehouseOnHand)} {data.unit}</dd></div>
                <div className="rounded-lg border p-2"><dt className="text-xs text-muted-foreground">Free (not reserved)</dt><dd className="font-semibold tabular-nums">{formatQty(data.free)} {data.unit}</dd></div>
                <div className="rounded-lg border border-primary/40 bg-primary/5 p-2">
                  <dt className="text-xs text-muted-foreground">Reserved for this project</dt>
                  <dd className="font-semibold tabular-nums">{formatQty(data.reservedForThisProject.quantity)} {data.unit}</dd>
                  {data.reservedForThisProject.salesOrders.length > 0 && <p className="text-[11px] text-muted-foreground">Sales Order {data.reservedForThisProject.salesOrders.join(", ")}</p>}
                </div>
                <div className="rounded-lg border p-2"><dt className="text-xs text-muted-foreground">Reserved for other projects</dt><dd className="font-semibold tabular-nums">{formatQty(data.reservedForOthersTotal)} {data.unit}</dd></div>
              </dl>
              {data.reservedForOthers.length > 0 ? (
                <ul className="divide-y rounded-lg border">
                  {data.reservedForOthers.map((r) => (
                    <li key={r.projectId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <span>
                        <Link className="font-medium hover:underline" href={`/projects/${r.projectId}?tab=planning`}>{r.code}</Link> <span className="text-xs text-muted-foreground">{r.name}</span>
                        {r.salesOrders.length > 0 && <span className="block text-[11px] text-muted-foreground">Sales Order {r.salesOrders.join(", ")}</span>}
                      </span>
                      <span className="tabular-nums">{formatQty(r.quantity)} {data.unit}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">No other project has reserved this item.</p>
              )}
              <p className="text-xs text-muted-foreground">Stock reserved for another project can only be used after that project&apos;s reservation is released by someone who may see that project. {data.atSites !== "0" ? `${formatQty(data.atSites)} ${data.unit} is already at project sites.` : ""}</p>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * "Issue to site" from a planning row: where the warehouse stock for this item lies (per warehouse: reserved for
 * this project, free, held for other projects) and a link to issue it from the chosen warehouse. The issue page
 * itself still enforces what remains on the Sales Order and what the warehouse can give.
 */
export function IssueToSiteButton({ itemBrandId, projectId, remaining, unit }: { itemBrandId: string; projectId: string; remaining: string; unit: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Breakdown | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function show() {
    setOpen(true);
    setData(null);
    setError(null);
    const res = await callAction(stockBreakdownAction, itemBrandId, projectId);
    if (res.ok) setData(res.data as Breakdown);
    else setError(res.error);
  }
  const usable = (data?.byWarehouse ?? []).filter((w) => Number(w.usableForThisProject) > 0);
  return (
    <>
      <button type="button" onClick={show} className="mt-0.5 inline-flex items-center gap-1 text-xs font-medium text-emerald-700 hover:underline focus-visible:underline focus-visible:outline-none dark:text-emerald-400">
        <Truck className="size-3.5" aria-hidden /> Issue to site
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Issue to site</DialogTitle>
            <DialogDescription>{data?.item ?? "Loading…"} · {formatQty(remaining)} {unit} still to send to site</DialogDescription>
          </DialogHeader>
          {error && <p className="text-sm text-destructive">{error}</p>}
          {!data && !error && <Loader2 className="mx-auto my-6 animate-spin" />}
          {data && (
            <div className="space-y-3 text-sm">
              {usable.length === 0 ? (
                <p className="rounded-lg border border-dashed p-3 text-muted-foreground">No warehouse stock this project can use right now{Number(data.reservedForOthersTotal) > 0 ? ` (${formatQty(data.reservedForOthersTotal)} ${data.unit} is held for other projects)` : ""}. Order it from material planning.</p>
              ) : (
                <ul className="divide-y rounded-lg border">
                  {usable.map((w) => (
                    <li key={w.locationId} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium">{w.name}</p>
                        <p className="text-xs text-muted-foreground">
                          On hand {formatQty(w.onHand)} · reserved for this project {formatQty(w.reservedForThisProject)} · free {formatQty(w.free)}
                          {Number(w.reservedForOthers) > 0 ? ` · held for others ${formatQty(w.reservedForOthers)}` : ""}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="font-semibold tabular-nums">{formatQty(w.usableForThisProject)} {data.unit}</p>
                        <p className="text-[11px] text-muted-foreground">can go to site</p>
                      </div>
                      <Button asChild size="sm" className="w-full sm:w-auto">
                        <Link href={`/projects/${projectId}/issue?from=${w.locationId}`}>
                          <Truck /> Issue from here
                        </Link>
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-muted-foreground">Issuing creates a site challan: stock leaves the warehouse and the site confirms receipt with photos and the signed challan. You can issue several items together on the next screen.</p>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
