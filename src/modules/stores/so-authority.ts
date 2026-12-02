import "server-only";
import type { Tx } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { addQty, cmpQty, fmtQty, qtyUnits, subQty } from "@/lib/money";
import { dec3 } from "@/modules/commercial/core";

/**
 * The confirmed Sales Order is the authority for project material (Batch 5): a project can reserve and issue only the
 * items / brands on its confirmed orders, and never more than they carry.
 *
 *   total   Σ quantity of the project's confirmed Sales Order material lines for the item–brand
 *   used    already sent / delivered against it: challan lines into the project site (drafts count, so two drafts
 *           cannot both be dispatched; shortfall written off is released) + direct supplier receipts at the site
 *           + client deliveries − material that left the site again
 */
const CONFIRMED = ["APPROVED", "PARTIALLY_FULFILLED", "FULFILLED"] as const;

export async function soAuthority(tx: Tx, organizationId: string, projectId: string, itemBrandIds: string[]) {
  // Serialise concurrent issues / reservations for the project's orders.
  await tx.$queryRaw`SELECT id FROM sales_orders WHERE organization_id = ${organizationId}::uuid AND project_id = ${projectId}::uuid ORDER BY id FOR UPDATE`;
  const out = new Map<string, { name: string; total: string; used: string; remaining: string }>();
  if (!itemBrandIds.length) return out;
  const [lines, challans, stock, names] = await Promise.all([
    tx.soLine.findMany({ where: { kind: "MATERIAL", itemBrandId: { in: itemBrandIds }, so: { organizationId, projectId, status: { in: [...CONFIRMED] } } }, select: { itemBrandId: true, quantity: true } }),
    tx.$queryRaw<{ ib: string; qty: string }[]>`
      SELECT cl.item_brand_id::text AS ib, COALESCE(SUM(cl.quantity - cl.written_off_qty), 0)::text AS qty
      FROM challan_lines cl JOIN challans c ON c.id = cl.challan_id JOIN stock_locations t ON t.id = c.to_location_id
      WHERE c.organization_id = ${organizationId}::uuid AND c.status <> 'CANCELLED' AND c.type IN ('ISSUE_TO_SITE', 'SITE_TO_SITE')
        AND t.type = 'SITE' AND t.project_id = ${projectId}::uuid AND cl.item_brand_id = ANY(${itemBrandIds}::uuid[])
      GROUP BY 1`,
    tx.$queryRaw<{ ib: string; qty: string }[]>`
      SELECT m.item_brand_id::text AS ib, COALESCE(SUM(
        (CASE WHEN m.type = 'REVERSAL' THEN -m.quantity ELSE m.quantity END) *
        (CASE
          WHEN l.type = 'SITE' AND l.project_id = ${projectId}::uuid AND COALESCE(o.type, m.type) = 'RECEIPT' THEN 1
          WHEN l.type = 'SITE' AND l.project_id = ${projectId}::uuid AND COALESCE(o.type, m.type) IN ('TRANSFER_OUT', 'RETURN_TO_SUPPLIER') THEN -1
          WHEN l.type <> 'SITE' AND m.project_id = ${projectId}::uuid AND COALESCE(o.type, m.type) = 'CLIENT_DELIVERY' THEN 1
          ELSE 0 END)), 0)::text AS qty
      FROM stock_transactions m JOIN stock_locations l ON l.id = m.location_id LEFT JOIN stock_transactions o ON o.id = m.reversal_of_id
      WHERE m.organization_id = ${organizationId}::uuid AND m.item_brand_id = ANY(${itemBrandIds}::uuid[])
      GROUP BY 1`,
    tx.itemBrand.findMany({ where: { id: { in: itemBrandIds } }, select: { id: true, item: { select: { name: true } }, brand: { select: { name: true } } } }),
  ]);
  const name = new Map(names.map((n) => [n.id, `${n.item.name} – ${n.brand.name}`]));
  const sum = (rows: { ib: string; qty: string }[], ib: string) => fmtQty(qtyUnits(rows.find((r) => r.ib === ib)?.qty ?? "0"));
  for (const ib of itemBrandIds) {
    const total = lines.filter((l) => l.itemBrandId === ib).reduce((a, l) => addQty(a, dec3(l.quantity)), "0");
    const used0 = addQty(sum(challans, ib), sum(stock, ib));
    const used = cmpQty(used0, "0") > 0 ? used0 : "0";
    const left = subQty(total, used);
    out.set(ib, { name: name.get(ib) ?? "This item", total, used, remaining: cmpQty(left, "0") > 0 ? left : "0" });
  }
  return out;
}

/** Refuses site issues of an item that is not on a confirmed Sales Order of the project, or beyond what it still allows. */
export async function assertIssueWithinSalesOrder(tx: Tx, organizationId: string, projectId: string, lines: { itemBrandId: string; quantity: string }[]) {
  const wanted = new Map<string, string>();
  for (const l of lines) wanted.set(l.itemBrandId, addQty(wanted.get(l.itemBrandId) ?? "0", l.quantity));
  const auth = await soAuthority(tx, organizationId, projectId, [...wanted.keys()]);
  for (const [ib, qty] of wanted) {
    const a = auth.get(ib)!;
    if (cmpQty(a.total, "0") <= 0) throw new ValidationError(`${a.name} is not on a confirmed Sales Order of this project, so it cannot be issued to site. Add it to the Sales Order (amendment) first.`, { itemBrandId: "Not on the Sales Order." });
    if (cmpQty(qty, a.remaining) > 0) throw new ValidationError(`${a.name}: only ${a.remaining} is still authorised by the confirmed Sales Order (ordered ${a.total}, already sent / delivered ${a.used}); ${qty} was entered.`, { quantity: `Max ${a.remaining}.` });
  }
}
