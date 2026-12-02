"use server";

import { runAction } from "@/lib/actions";
import { stockBreakdown } from "./reservation-breakdown";

/** Read-only: stock and reservation breakdown of one item–brand for a project. */
export async function stockBreakdownAction(itemBrandId: string, projectId: string | null) {
  return runAction(async (a) => stockBreakdown(a, { itemBrandId: String(itemBrandId), projectId: projectId ? String(projectId) : null }));
}
