/** The project's Sales Order items that were not filled in, with why nothing is left to buy. */
export function PlanSkipped({ items, projectId }: { items: { itemBrandId: string; label: string; reason: string }[]; projectId: string }) {
  if (!items.length) return null;
  return (
    <details className="rounded-lg border bg-muted/30 px-3 py-2 text-xs">
      <summary className="cursor-pointer text-muted-foreground">
        {items.length} other Sales Order item{items.length === 1 ? "" : "s"} not added — nothing left to buy
      </summary>
      <ul className="mt-2 space-y-1">
        {items.map((s) => (
          <li key={s.itemBrandId}>
            <span className="font-medium">{s.label}</span> <span className="text-muted-foreground">— {s.reason}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-muted-foreground">
        Items added by a Sales Order amendment appear here only after the amendment is approved. See the full picture in{" "}
        <a className="text-primary hover:underline" href={`/material-planning?projectId=${projectId}`}>
          material planning
        </a>
        .
      </p>
    </details>
  );
}
