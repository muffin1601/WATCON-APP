"use client";

import { AlertTriangle, CalendarRange, UserRound } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useQueryParams } from "@/hooks/use-query-params";
import { cn } from "@/lib/utils";

function Toggle({ active, onClick, children, label }: { active: boolean; onClick: () => void; children: ReactNode; label: string }) {
  return (
    <Button type="button" variant="outline" size="sm" aria-pressed={active} aria-label={label} onClick={onClick} className={cn("h-9 bg-card", active && "border-primary/40 bg-primary/8 text-primary hover:bg-primary/10 hover:text-primary")}>
      {children}
    </Button>
  );
}

/** Boolean URL flag toggle (e.g. overdue=1, mine=1). */
export function FlagToggle({ param, label, icon }: { param: string; label: string; icon: "overdue" | "mine" }) {
  const { get, setParams } = useQueryParams();
  const active = get(param) === "1";
  const Icon = icon === "overdue" ? AlertTriangle : UserRound;
  return (
    <Toggle active={active} label={label} onClick={() => setParams({ [param]: active ? null : "1" })}>
      <Icon /> {label}
    </Toggle>
  );
}

function isoDay(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Due-date window for the quick toggles: today, the current week (Mon–Sun) or the current calendar month. */
function dueWindow(range: "today" | "week" | "month"): [string, string] {
  const now = new Date();
  if (range === "today") return [isoDay(now), isoDay(now)];
  if (range === "week") {
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
    return [isoDay(monday), isoDay(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6))];
  }
  return [isoDay(new Date(now.getFullYear(), now.getMonth(), 1)), isoDay(new Date(now.getFullYear(), now.getMonth() + 1, 0))];
}

/** Sets dueFrom/dueTo to today / this week / this month (toggles off when already applied). */
export function DueToggle({ range }: { range: "today" | "week" | "month" }) {
  const { get, setParams } = useQueryParams();
  const [from, to] = dueWindow(range);
  const label = range === "today" ? "Due today" : range === "week" ? "Due this week" : "Due this month";
  const active = get("dueFrom") === from && get("dueTo") === to;
  return (
    <Toggle active={active} label={label} onClick={() => setParams(active ? { dueFrom: null, dueTo: null } : { dueFrom: from, dueTo: to })}>
      <CalendarRange /> {label}
    </Toggle>
  );
}

/** Kept for existing callers. */
export function DueThisMonthToggle() {
  return <DueToggle range="month" />;
}
