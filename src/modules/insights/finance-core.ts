import "server-only";
import { addMoney, cmpMoney, percent } from "@/lib/money";

/**
 * Project financial position, aggregated from the operational documents.
 * Definitions are deliberately simple and are shown to users next to every figure
 * (see KPI_HELP). This is an operational sub-ledger, not a general ledger.
 */
export type ProjectFinancials = {
  contractValue: string;
  billed: string;
  billedTaxable: string;
  certified: string;
  received: string;
  receivable: string;
  committed: string;
  receivedValue: string;
  supplierBilled: string;
  supplierBilledTaxable: string;
  paid: string;
  payable: string;
  materialCost: string;
  margin: string;
  marginPct: string | null;
};

export const KPI_HELP = {
  contractValue: "Total value (incl. GST) of active, completed or closed client purchase orders, plus approved sales orders not linked to a client PO — after revisions and amendments.",
  billed: "Running bills certified by the client (incl. GST). An advance billed on an advance bill is counted once — not again when later bills recover it. There is no invoice system.",
  certified: "Value certified by the client on running bills (excl. GST). An advance billed on an advance bill is counted once — not again when later bills recover it.",
  received: "Client receipts recorded against this project (cash/bank + TDS deducted by the client).",
  receivable: "Certified running bills' net payable minus the client payments applied to them (oldest bill first). Invoices are records only.",
  committed: "Purchase orders approved or later (incl. GST), excluding drafts, rejected and cancelled orders.",
  receivedValue: "Material accepted at site on posted receipts, valued at the PO rate (excl. GST).",
  supplierBilled: "Approved supplier bills (incl. GST).",
  paid: "Supplier payments recorded against this project (refunds of client advances excluded).",
  payable: "Approved supplier bills' net payable (after TDS) minus payments and supplier notes.",
  materialCost: "Cost of material delivered to the client or used at site, valued at this project's average purchase cost (excl. GST). Stock still lying at site is not counted.",
  margin: "Billed revenue excluding GST minus the cost of material delivered or used. Labour and overheads are not included.",
} as const;

const ZERO = "0.00";

export function emptyFinancials(): ProjectFinancials {
  return { contractValue: ZERO, billed: ZERO, billedTaxable: ZERO, certified: ZERO, received: ZERO, receivable: ZERO, committed: ZERO, receivedValue: ZERO, supplierBilled: ZERO, supplierBilledTaxable: ZERO, paid: ZERO, payable: ZERO, materialCost: ZERO, margin: ZERO, marginPct: null };
}

export function sumFinancials(list: ProjectFinancials[]): ProjectFinancials {
  const t = emptyFinancials();
  const keys = ["contractValue", "billed", "billedTaxable", "certified", "received", "receivable", "committed", "receivedValue", "supplierBilled", "supplierBilledTaxable", "paid", "payable", "materialCost", "margin"] as const;
  for (const f of list) for (const k of keys) t[k] = addMoney(t[k], f[k]);
  t.marginPct = cmpMoney(t.billedTaxable, ZERO) > 0 ? percent(t.margin, t.billedTaxable) : null;
  return t;
}
