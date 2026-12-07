import "server-only";
import { COL } from "@/lib/firebase/paths";
import { col, nowTs, ref } from "@/lib/firebase/store";
import { inventoryIntegrityReport } from "@/modules/inventory/integrity";
import { accountsReconciliation } from "@/modules/insights/project-accounts";

/**
 * Nightly background reconciliation (Firebase backend). Runs the SAME reports the Accounts and Inventory
 * screens use (no second implementation of the rules), stores a compact result in `summaries/reconciliation`
 * and tells the Super Admins when something does not add up. Read-only with respect to business data:
 * it reports, it never "fixes".
 */
export async function runReconciliation(orgId: string, day: string): Promise<{ stockErrors: number; stockWarnings: number; accountErrors: number }> {
  const [stock, accounts] = await Promise.all([inventoryIntegrityReport(orgId), accountsReconciliation(orgId)]);
  const stockErrors = stock.errors;
  const accountErrors = accounts.errors;
  await ref(orgId, COL.summaries, "reconciliation").set({
    day,
    ranAt: nowTs(),
    stock: { errors: stockErrors, warnings: stock.warnings, sample: stock.issues.filter((i) => i.severity === "error").slice(0, 10).map((i) => ({ code: i.code, detail: i.detail })) },
    accounts: { errors: accountErrors, sample: accounts.issues.slice(0, 10) },
  });
  if (stockErrors + accountErrors > 0) {
    const admins = await col(orgId, COL.users).where("roleKey", "==", "SUPER_ADMIN").where("status", "==", "ACTIVE").get();
    await Promise.all(
      admins.docs.map((u) =>
        col(orgId, COL.notifications)
          .doc(`recon_${day}_${u.id}`)
          .create({ userId: u.id, type: "RECONCILIATION", title: "Reconciliation found differences", body: `${stockErrors} stock and ${accountErrors} accounts difference(s) on ${day}. Open Accounts › Reconciliation.`, link: "/accounts", readAt: null, createdAt: nowTs() })
          .catch((e: { code?: number }) => {
            if (e?.code !== 6) throw e;
          }),
      ),
    );
  }
  return { stockErrors, stockWarnings: stock.warnings, accountErrors };
}
