import "server-only";
import { adminDb } from "@/lib/firebase/admin";
import { COL, colPath } from "@/lib/firebase/paths";
import { orgRecord } from "./settings.fs";

/** Data for the app shell on every page: company name + unread notification count. */
type Shell = { orgName: string | null; unread: number };

export async function getShellData(organizationId: string, userId: string): Promise<Shell> {
  const [org, unread] = await Promise.all([
    orgRecord(organizationId).catch(() => null),
    // count() aggregation: billed as one read per 1,000 matching index entries, no documents loaded.
    adminDb().collection(colPath(organizationId, COL.notifications)).where("userId", "==", userId).where("readAt", "==", null).count().get(),
  ]);
  return { orgName: org?.name ?? null, unread: unread.data().count };
}
