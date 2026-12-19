"use client";

import { CheckCircle2, Loader2, Pencil } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { MilestoneBuilder, type SavedTemplate } from "@/components/commercial/milestone-builder";
import { DocStatusBadge, Section } from "@/components/commercial/ui";
import { Button } from "@/components/ui/button";
import { callAction } from "@/lib/call-action";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { DEFAULT_CLIENT_MILESTONES, toInput, type MilestoneInput } from "@/modules/commercial/payment-terms";
import { markMilestoneAchievedAction, setSoMilestonesAction } from "@/modules/sales/quotation-actions";

export type BillingMilestone = { id: string; label: string; basis: string; percent: string | null; amount: string; trigger: string; triggerLabel: string; dueDate: string | null; days: number | null; note: string | null; scope?: string; achievedAt: string | null; eligible: string; eligibleReason: string; received: string; dueNow: string; state: string };
export type Billing = { contractValue: string; eligible: string; received: string; dueNow: string; remaining: string; milestones: BillingMilestone[]; can: { editSchedule: boolean; markAchieved: boolean } };

const COLORS = ["bg-sky-500", "bg-emerald-500", "bg-amber-500", "bg-violet-500", "bg-rose-500", "bg-teal-500"];
const EVENT_TRIGGERS = ["ON_DRAWINGS", "ON_INSTALLATION", "ON_COMPLETION", "CUSTOM", "ON_DELIVERY", "NET_DAYS"];

/** Sales order payment schedule: contract → due → received (client payments), per milestone. No invoices. */
export function SoBilling({ soId, billing, savedTemplates }: { soId: string; billing: Billing; today?: string; savedTemplates: SavedTemplate[] }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [schedule, setSchedule] = useState<MilestoneInput[]>(billing.milestones.length ? billing.milestones.map((m) => toInput(m)) : DEFAULT_CLIENT_MILESTONES.map((m) => ({ ...m })));
  const [busy, setBusy] = useState<string | null>(null);
  const b = billing;
  const pctOf = (v: string) => (Number(b.contractValue) > 0 ? Math.min(100, (Number(v) / Number(b.contractValue)) * 100) : 0);

  async function saveSchedule() {
    setBusy("schedule");
    const res = await callAction(setSoMilestonesAction, soId, { milestones: schedule });
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    toast.success("Payment schedule saved.");
    setEditing(false);
    router.refresh();
  }
  async function achieved(m: BillingMilestone) {
    const note = window.prompt(`Confirm “${m.label}” has been reached (the payment becomes due — it is not a payment). Note (optional):`, "");
    if (note === null) return;
    setBusy(m.id);
    const res = await callAction(markMilestoneAchievedAction, m.id, note || null);
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    toast.success("Milestone confirmed — the payment is now due.");
    router.refresh();
  }


  const cards: [string, string, string?][] = [
    ["Contract value", b.contractValue],
    ["Due so far", b.eligible, "What the schedule allows today"],
    ["Received", b.received, "client payments for this order"],
    ["Due now", b.dueNow, "due and not yet received"],
    ["Remaining", b.remaining, "contract − received"],
  ];

  return (
    <Section
      title="Payment schedule"
      id="billing"
      actions={b.can.editSchedule && !editing && (
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          <Pencil /> {b.milestones.length ? "Edit schedule" : "Add payment schedule"}
        </Button>
      )}
    >
      {editing ? (
        <div className="space-y-3">
          <MilestoneBuilder total={b.contractValue} value={schedule} onChange={setSchedule} savedTemplates={savedTemplates} canSaveTemplate requireFull={false} />
          <div className="flex gap-2">
            <Button onClick={saveSchedule} disabled={busy === "schedule"}>
              {busy === "schedule" && <Loader2 className="animate-spin" />} Save schedule
            </Button>
            <Button variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : !b.milestones.length ? (
        <p className="text-sm text-muted-foreground">No payment schedule — the client pays the running bills. Add a schedule (e.g. 50% advance / 40% delivery / 10% installation) to track when payments are due.</p>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {cards.map(([label, value, hint]) => (
              <div key={label} className="rounded-lg border p-2.5">
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="text-sm font-semibold tabular-nums">{formatINR(value)}</p>
                {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
              </div>
            ))}
          </div>
          <div className="space-y-1">
            {[["Due", b.eligible, "bg-amber-400"], ["Received", b.received, "bg-emerald-500"]].map(([label, value, color]) => (
              <div key={label} className="flex items-center gap-2 text-xs">
                <span className="w-16 text-muted-foreground">{label}</span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                  <div className={cn("h-full", color)} style={{ width: `${pctOf(value!)}%` }} />
                </div>
                <span className="w-10 text-right tabular-nums">{Math.round(pctOf(value!))}%</span>
              </div>
            ))}
          </div>
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[600px] text-sm">
              <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Milestone</th>
                  <th className="px-3 py-2 text-right font-medium">Amount</th>
                  <th className="px-3 py-2 text-right font-medium">Due so far</th>
                  <th className="px-3 py-2 text-right font-medium">Received</th>
                  <th className="px-3 py-2 text-right font-medium">Due now</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {b.milestones.map((m, i) => (
                  <tr key={m.id} className="align-top">
                    <td className="px-3 py-2">
                      <span className="flex items-center gap-2 font-medium">
                        <span className={cn("size-2.5 rounded-full", COLORS[i % COLORS.length])} />
                        {m.label}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {m.basis === "PERCENT" && m.percent ? `${m.percent}% · ` : ""}
                        {m.triggerLabel}
                        {m.dueDate ? ` · ${m.dueDate}` : ""}
                        {m.days !== null ? ` · ${m.days} days` : ""}
                        {m.scope === "TOTAL" ? " · billed on total" : " · billed per item"}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatINR(m.amount)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {formatINR(m.eligible)}
                      <span className="block text-[11px] text-muted-foreground">{m.eligibleReason}</span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatINR(m.received)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatINR(m.dueNow)}</td>
                    <td className="px-3 py-2">
                      {/* Status, with the "Confirm reached" action under it (keeps the table within the page). */}
                      <div className="flex flex-col items-start gap-1">
                        <DocStatusBadge status={m.state} />
                        {b.can.markAchieved && !m.achievedAt && EVENT_TRIGGERS.includes(m.trigger) && m.eligible !== m.amount && (
                          <Button size="sm" variant="ghost" className="-ml-2 h-7 px-2" onClick={() => achieved(m)} disabled={busy === m.id}>
                            {busy === m.id ? <Loader2 className="animate-spin" /> : <CheckCircle2 />} Confirm reached
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted-foreground">A milestone being due never means it is paid. “Received” is the client money recorded for this order (client payments), set against the milestones in order.</p>
        </div>
      )}
    </Section>
  );
}
