import { cn } from "@/lib/utils";

/** First line of a multi-line line description (the item name). */
export const firstLine = (text: string | null | undefined) => String(text ?? "").split("\n")[0]!.trim();

/**
 * A document line's description: the first line (item name) as the title, any further lines (specs) underneath in
 * small grey text, cut to two lines — the full text shows on hover. Keeps tables readable with long item specs.
 */
export function LineText({ text, className }: { text: string | null | undefined; className?: string }) {
  const [head, ...rest] = String(text ?? "").split("\n");
  const more = rest.join("\n").trim();
  return (
    <div className={className} title={more ? String(text) : undefined}>
      <div className="font-medium">{head}</div>
      {more && <div className={cn("line-clamp-2 text-xs whitespace-pre-line text-muted-foreground")}>{more}</div>}
    </div>
  );
}
