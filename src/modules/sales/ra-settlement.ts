/**
 * Client money settles RUNNING BILLS, never invoices (owner rule 2026-12-02). Invoices are made in the
 * accounting software and recorded here for reference only; what the client has paid is recorded as client
 * payments, and those payments are applied to running bills automatically, oldest first. Whatever a payment
 * does not cover yet is the client's advance, and it is used automatically when the next bill is certified.
 *
 * The settlement is CALCULATED, not stored, so a new receipt, a cancelled receipt, a refund or a newly
 * certified bill always re-settles consistently:
 *
 *   bills     certified running bills of the project (client-certified onward), oldest bill first;
 *             each owes its net payable.
 *   receipts  posted client receipts of the project, oldest first; each brings received + TDS − refunded.
 *   pass 1    receipts made against a sales order pay that order's bills only;
 *   pass 2    receipts with no sales order pay any remaining bill of the project.
 *
 *   advances  receipts marked `isAdvance` (owner rule 2026-12-10) never pay bills: each certified bill RECOVERS
 *             part of the advance (its advanceRecovery — a % of the bill value — already deducted from its net).
 *
 * A receipt's unapplied rest is its advance (what can be refunded). Receipts allocated to invoices under the
 * old rule are treated the same way: their allocation rows stay as history but no longer drive anything.
 */

export type RaSettlement = {
  /** paid = ordinary client money applied; recovered = advance taken back on the bill (already out of `due`). */
  bills: Map<string, { number: string; soId: string | null; due: string; paid: string; recovered: string }>;
  receipts: Map<string, { number: string; soId: string | null; pool: string; applied: string; free: string }>;
  /** receipt id → bills it paid (oldest first). */
  applications: Map<string, { billId: string; number: string; amount: string }[]>;
};
