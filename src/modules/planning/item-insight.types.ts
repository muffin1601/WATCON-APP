// Public contract (types only) of the item purchase insight — safe to import from client components.
export type SupplierRate = {
  partyId: string;
  partyName: string;
  /** Net unit rate after discount, excl. GST. */
  netRate: string;
  rate: string;
  discountPct: string;
  gstRate: string;
  source: "QUOTE" | "PO";
  number: string;
  href: string;
  date: string | null;
  validUntil: string | null;
  expired: boolean;
  lowest: boolean;
};

export type ItemPurchaseInsight = {
  item: { name: string; code: string; unit: string; brand: string };
  /** Latest rate per supplier from quotations (still valid first) and agreed purchase orders, lowest first. */
  rates: SupplierRate[];
  openPos: { id: string; number: string; status: string; supplier: string; project: string | null; ordered: string; received: string; expectedDate: string | null; href: string; receiptHref: string | null }[];
  openRfqs: { id: string; number: string; status: string; project: string | null; quantity: string; quotes: number; href: string }[];
};

