import "server-only";
import { fmtMoney, money } from "@/lib/money";
import {
  accountsReconciliationFs,
  materialCostByProject,
  projectAccountsDashboardFs,
  accountsOverviewFs,
  projectPurchasesFs,
  projectTransactionsFs,
} from "./accounts.fs";


/**
 * Project Accounts dashboard (workflow v2 · Phase 8) — operational, not a general ledger.
 *
 * Client side: from `clientAccount` (contract, billed, received, outstanding, unbilled, advances, remaining).
 * Supplier side:
 *   poValue        approved purchase-order lines for this project — incl. lines of combined / general
 *                  POs allocated to this project's requirements (a commitment, NOT an expense)
 *   supplierBills  approved supplier bills of this project (incl. GST)
 *   paymentsMade   supplier payments of this project (refunds to clients excluded)
 *   advances       supplier payments not yet set against bills
 *   outstanding    approved bills' net payable − paid − supplier notes
 * Financial summary (all excl. GST):
 *   materialCost   material that actually reached the project — site receipts at their purchase cost,
 *                  issues / client deliveries from stock at the average purchase cost, net of returns.
 *                  General-stock purchases become project cost only when issued to the project.
 *   otherExpenses  approved supplier bills of this project for non-stock lines (services, labour)
 *                  and freight / charges — material lines are already in materialCost
 *   estRemaining   open requirements still to be issued × last purchase rate (estimate)
 *   estProfit      contract value (excl. GST) − (materialCost + otherExpenses + estRemaining)
 *   revenue        recognised revenue = running bills certified by the client (excl. GST); contract value is not revenue
 *   actualMargin   revenue − (materialCost + otherExpenses), only once something is certified
 */
export type ProjectTxn = { key: string; date: string; kind: string; number: string; party: string | null; amount: string | null; flow: "IN" | "OUT" | "NONE"; status: string; href: string; proofs: number };

export type SupplierSide = { poValue: string; supplierBills: string; paymentsMade: string; advances: string; outstanding: string };
export type FinancialSummary = {
  contractTaxable: string;
  revenue: string;
  materialCost: string;
  otherExpenses: string;
  estRemaining: string;
  unpricedLines: number;
  estProfit: string;
  estProfitPct: string | null;
  actualMargin: string | null;
  actualMarginPct: string | null;
};

export async function projectMaterialCost(organizationId: string, projectId: string) {
  return fmtMoney(money((await materialCostByProject(organizationId, [projectId])).get(projectId) ?? "0"));
}

export const projectAccountsDashboard = projectAccountsDashboardFs;

/** Company-wide accounts overview (same figures as each project's Accounts tab, summed; warehouse / office apart). */
export const accountsOverview = accountsOverviewFs;
export type { AccountsOverview, ProjectMoneyFigures } from "./accounts.fs";



/** Chronological money and material history of a project, newest first, linked to each record and its proofs. */
export const projectTransactions = projectTransactionsFs;

/**
 * Stored settlement counters vs their authoritative records (allocations / refunds). Must be empty.
 * Read-only; also printed by scripts/audit-stock-postings.ts.
 */
export const accountsReconciliation = accountsReconciliationFs;

/**
 * Section D of project accounts: every purchase order issued for this project with its supplier position
 * (`poFinancial`, decimal-safe). Warehouse and office purchases (no project) are never listed or charged here.
 */
export const projectPurchases = projectPurchasesFs;
