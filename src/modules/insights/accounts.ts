import "server-only";
import { z } from "zod";
import { requirePermission } from "@/modules/commercial/core";
import type { Actor } from "@/lib/permissions/definitions";
import { partyLedgerFs, projectAccountsSummary as projectAccountsSummaryFs } from "./accounts.fs";

/** Project accounts (one row per accessible project) and party ledgers. Operational sub-ledger, not a GL. */

export const projectAccountsSummary = projectAccountsSummaryFs;

export type LedgerEntry = {
  key: string;
  date: string;
  type: string;
  number: string;
  href: string;
  project: string | null;
  description: string;
  debit: string;
  credit: string;
  balance: string;
};

const ledgerQuery = z.object({ partyId: z.string().uuid(), projectId: z.string().uuid().optional().catch(undefined) });

/**
 * Party ledger: every live supplier bill, certified running bill, payment, receipt and supplier note with this party, oldest first.
 * Debit = the party owes us more (certified running bill, our payment to them, notes reducing what we owe).
 * Credit = we owe them more / they paid us (supplier bill, client receipt, client credit note).
 * Balance > 0 → receivable from the party (Dr); < 0 → payable to the party (Cr).
 */
export async function partyLedger(actor: Actor, raw: unknown) {
  requirePermission(actor, "accounts.view");
  return partyLedgerFs(actor, ledgerQuery.parse(raw));
}
