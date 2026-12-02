/**
 * Read-only compatibility report for invoices generated inside WATCON before official invoices moved to your accounting software
 * (2026-12-01). Lists, per organisation, what a person should check — it never changes or converts anything:
 *   - issued legacy tax invoices with no verified invoice reference (link them from the invoice page after checking);
 *   - legacy drafts (cannot be issued any more — cancel them or leave them);
 *   - legacy proformas that received money (advance requests, not tax invoices);
 *   - legacy invoices whose verified invoice total differs;
 *   - running bills carrying BOTH a legacy invoice and allocations (ambiguous — resolve by hand).
 *
 *   DATABASE_URL=postgresql://…local… npx tsx --conditions=react-server scripts/report-legacy-invoices.ts
 *
 * Never point it at production without the owner's approval (it only reads, but still).
 */
import "dotenv/config";
import { db } from "../src/lib/db";
import { legacyInvoiceReport } from "../src/modules/sales/invoice-record";

async function main() {
  const orgs = await db.organization.findMany({ select: { id: true, name: true } });
  for (const o of orgs) {
    const r = await legacyInvoiceReport(o.id);
    console.log(`\n${o.name}`);
    console.log(`  legacy invoices without a verified invoice reference: ${r.unverified.length}`);
    for (const i of r.unverified) console.log(`    ${i.number} · ${i.project.code} · ${i.invoiceDate.toISOString().slice(0, 10)} · total ${i.total} · received ${i.receivedAmount} · ${i.status}`);
    console.log(`  legacy drafts (cannot be issued any more): ${r.drafts.length}`);
    for (const i of r.drafts) console.log(`    ${i.number} · ${i.project.code} · ${i.total}`);
    console.log(`  legacy proformas with receipts: ${r.proformas.length}`);
    for (const i of r.proformas) console.log(`    ${i.number} · ${i.project.code} · received ${i.receivedAmount}`);
    console.log(`  verified with a difference: ${r.linkedWithDifference.length}`);
    for (const i of r.linkedWithDifference) console.log(`    ${i.number} ↔ ${i.externalRef} · difference ${i.discrepancyAmount}`);
    console.log(`  AMBIGUOUS running bills (legacy invoice + allocation): ${r.ambiguousRunningBills.length}`);
    for (const b of r.ambiguousRunningBills) console.log(`    ${b.number} · legacy ${b.legacyInvoice}`);
  }
  await db.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await db.$disconnect();
  process.exit(1);
});
