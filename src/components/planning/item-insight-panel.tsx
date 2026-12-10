"use client";

import { BadgeIndianRupee, Loader2, MessageSquareQuote, ShoppingCart, Truck } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { DocStatusBadge } from "@/components/commercial/ui";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { callAction } from "@/lib/call-action";
import { formatDate, formatQty } from "@/lib/format";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { itemPurchaseInsightAction } from "@/modules/planning/breakdown-actions";
import type { ItemPurchaseInsight } from "@/modules/planning/item-insight.types";

/**
 * "Rates & orders" for one planning row, in a side panel loaded only when opened: supplier rates side by side
 * (quotations and past orders), the open purchase orders and rate enquiries for the item, and the next actions.
 * Ordering goes through the normal planning order dialog, so Sales-Order purchase limits still apply.
 */
export function ItemInsightButton({ itemBrandId, label, toOrder, unit, onOrder, onRequestRates }: { itemBrandId: string; label: string; toOrder: string; unit: string; onOrder?: (partyId: string | null) => void; onRequestRates?: () => void }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ItemPurchaseInsight | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function show() {
    setOpen(true);
    setData(null);
    setError(null);
    const res = await callAction(itemPurchaseInsightAction, itemBrandId);
    if (res.ok) setData(res.data as ItemPurchaseInsight);
    else setError(res.error);
  }
  const canOrder = Number(toOrder) > 0;
  const act = (fn?: () => void) => () => {
    setOpen(false);
    fn?.();
  };
  return (
    <>
      <button type="button" onClick={show} className="mt-0.5 inline-flex items-center gap-1 text-xs text-primary hover:underline focus-visible:underline focus-visible:outline-none">
        <BadgeIndianRupee className="size-3.5" aria-hidden /> Rates &amp; orders
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
          <SheetHeader className="border-b">
            <SheetTitle>{label}</SheetTitle>
            <SheetDescription>{canOrder ? `${formatQty(toOrder)} ${unit} still to order` : "Nothing left to order"} · supplier rates, open orders and enquiries</SheetDescription>
          </SheetHeader>
          <div className="space-y-5 p-4">
            {error && <p className="text-sm text-destructive">{error}</p>}
            {!data && !error && <Loader2 className="mx-auto my-8 animate-spin" aria-label="Loading" />}
            {data && (
              <>
                {(onOrder || onRequestRates) && (
                  <div className="flex flex-wrap gap-2">
                    {onRequestRates && (
                      <Button size="sm" variant="outline" disabled={!canOrder} onClick={act(onRequestRates)}>
                        <MessageSquareQuote /> Request rates
                      </Button>
                    )}
                    {onOrder && (
                      <Button size="sm" disabled={!canOrder} onClick={act(() => onOrder(data.rates.find((r) => r.lowest)?.partyId ?? null))}>
                        <ShoppingCart /> {data.rates.some((r) => r.lowest) ? `Order from ${data.rates.find((r) => r.lowest)!.partyName}` : "Create purchase order"}
                      </Button>
                    )}
                  </div>
                )}

                <section aria-label="Supplier rates">
                  <h3 className="mb-2 text-sm font-semibold">Supplier rates</h3>
                  {data.rates.length === 0 ? (
                    <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">No quotation or past order for this item yet. Use “Request rates” to ask suppliers.</p>
                  ) : (
                    <ul className="divide-y rounded-lg border">
                      {data.rates.map((r) => (
                        <li key={r.partyId} className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm", r.lowest && "bg-emerald-50/70 dark:bg-emerald-950/30", r.expired && "opacity-60")}>
                          <div className="min-w-0 flex-1">
                            <div className="font-medium">
                              {r.partyName}
                              {r.lowest && <span className="ml-2 rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">Lowest</span>}
                            </div>
                            <div className="text-xs text-muted-foreground">
                              <Link href={r.href} className="hover:underline">{r.source === "QUOTE" ? "Quotation" : "Past order"} {r.number}</Link>
                              {r.date ? ` · ${formatDate(r.date)}` : ""}
                              {r.source === "QUOTE" && r.validUntil ? (r.expired ? ` · expired ${formatDate(r.validUntil)}` : ` · valid to ${formatDate(r.validUntil)}`) : ""}
                            </div>
                          </div>
                          <div className="text-right">
                            <div className="font-semibold tabular-nums">{formatINR(r.netRate)} <span className="text-xs font-normal text-muted-foreground">/ {data.item.unit}</span></div>
                            <div className="text-[11px] text-muted-foreground">{Number(r.discountPct) > 0 ? `₹${r.rate} − ${Number(r.discountPct)}% · ` : ""}GST {Number(r.gstRate)}%</div>
                          </div>
                          {onOrder && canOrder && !r.expired && (
                            <Button size="xs" variant="outline" onClick={act(() => onOrder(r.partyId))} aria-label={`Order from ${r.partyName}`}>
                              Order
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="mt-1 text-[11px] text-muted-foreground">Net rate after discount, excluding GST. Latest offer per supplier; a still-valid quotation is preferred over an older order price.</p>
                </section>

                <section aria-label="Open purchase orders">
                  <h3 className="mb-2 text-sm font-semibold">Open purchase orders</h3>
                  {data.openPos.length === 0 ? (
                    <p className="text-sm text-muted-foreground">None.</p>
                  ) : (
                    <ul className="divide-y rounded-lg border">
                      {data.openPos.map((p) => (
                        <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                          <div className="min-w-0 flex-1">
                            <Link href={p.href} className="font-medium hover:underline">{p.number}</Link> <DocStatusBadge status={p.status} />
                            <div className="text-xs text-muted-foreground">
                              {p.supplier}
                              {p.project ? ` · ${p.project}` : " · warehouse / general"}
                              {p.expectedDate ? ` · expected ${formatDate(p.expectedDate)}` : ""}
                            </div>
                          </div>
                          <div className="text-right text-xs tabular-nums">
                            {formatQty(p.received)} / {formatQty(p.ordered)} {data.item.unit}
                            <div className="text-muted-foreground">received</div>
                          </div>
                          {p.receiptHref && (
                            <Button asChild size="xs" variant="outline">
                              <Link href={p.receiptHref}><Truck /> Receive</Link>
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section aria-label="Open rate enquiries">
                  <h3 className="mb-2 text-sm font-semibold">Open rate enquiries</h3>
                  {data.openRfqs.length === 0 ? (
                    <p className="text-sm text-muted-foreground">None.</p>
                  ) : (
                    <ul className="divide-y rounded-lg border">
                      {data.openRfqs.map((r) => (
                        <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                          <span>
                            <Link href={r.href} className="font-medium hover:underline">{r.number}</Link> <DocStatusBadge status={r.status} />
                            <span className="block text-xs text-muted-foreground">{r.project ?? "General"} · {formatQty(r.quantity)} {data.item.unit} · {r.quotes} quotation{r.quotes === 1 ? "" : "s"}</span>
                          </span>
                          <Button asChild size="xs" variant="outline">
                            <Link href={r.href}>Compare</Link>
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
