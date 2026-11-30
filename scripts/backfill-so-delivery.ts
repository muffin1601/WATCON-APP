/**
 * One-time backfill (2026-11-30): before this date so_lines.delivered_qty only moved on client-delivery
 * challans, so orders delivered through site challans / direct supplier-to-site receipts showed 0%
 * progress and never became PARTIALLY_FULFILLED / FULFILLED. This recomputes delivered quantities and
 * sales-order statuses for every project with a confirmed sales order (refreshProjectDelivery), one
 * transaction per project. Dry run by default (prints what would change); `--apply` writes.
 *
 *   NODE_OPTIONS=--conditions=react-server npx tsx scripts/backfill-so-delivery.ts [--apply]
 *
 * Never point it at production without the owner's approval.
 */
import "dotenv/config";
import { db } from "../src/lib/db";
import { refreshProjectDelivery } from "../src/modules/stores/challan";

const apply = process.argv.includes("--apply");
class DryRun extends Error {}

async function main() {
  const projects = await db.salesOrder.findMany({ where: { status: { in: ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED", "CLOSED"] } }, distinct: ["projectId"], select: { projectId: true, project: { select: { code: true } } } });
  let changedLines = 0;
  let changedOrders = 0;
  for (const { projectId, project } of projects) {
    const snap = async (client: typeof db | Parameters<Parameters<typeof db.$transaction>[0]>[0]) => {
      const sos = await client.salesOrder.findMany({ where: { projectId }, select: { id: true, number: true, status: true, lines: { select: { id: true, lineNo: true, deliveredQty: true } } } });
      return new Map(sos.map((s) => [s.id, s]));
    };
    try {
      await db.$transaction(async (tx) => {
        const before = await snap(tx);
        await refreshProjectDelivery(tx, [projectId]);
        const after = await snap(tx);
        for (const [id, a] of after) {
          const b = before.get(id)!;
          if (a.status !== b.status) {
            changedOrders++;
            console.log(`${project.code} ${a.number}: status ${b.status} → ${a.status}`);
          }
          for (const l of a.lines) {
            const old = b.lines.find((x) => x.id === l.id)!;
            if (!old.deliveredQty.equals(l.deliveredQty)) {
              changedLines++;
              console.log(`${project.code} ${a.number} line ${l.lineNo}: delivered ${old.deliveredQty} → ${l.deliveredQty}`);
            }
          }
        }
        if (!apply) throw new DryRun();
      }, { timeout: 120_000 });
    } catch (e) {
      if (!(e instanceof DryRun)) throw e;
    }
  }
  console.log(`\n${projects.length} project(s); ${changedLines} line(s) and ${changedOrders} order status(es) ${apply ? "updated" : "would change (dry run — add --apply)"}.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
