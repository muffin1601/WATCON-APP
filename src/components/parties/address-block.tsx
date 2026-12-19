import { addressLine, type AddressSnapshot } from "@/modules/parties/addresses";

/** A bill-to / ship-to address frozen on a document (name, one-line address, GSTIN when asked, book label). */
export function AddressBlock({ a, gstin }: { a: AddressSnapshot; gstin?: boolean }) {
  return (
    <span className="block">
      <span className="block font-medium">{a.name}</span>
      <span className="block text-muted-foreground">{addressLine(a)}</span>
      {gstin && <span className="block font-mono text-xs">{a.gstin ?? "Unregistered"}</span>}
      {a.label && a.source === "BOOK" && <span className="block text-xs text-muted-foreground">{a.label}</span>}
    </span>
  );
}
