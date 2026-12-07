import { can, type Actor } from "@/lib/permissions/definitions";
import type { TracedDoc } from "./trace.types";

const VIEW_PERMISSION: Record<string, "pr.view" | "rfq.view" | "po.view" | "grn.view"> = {
  Requisition: "pr.view",
  "Rate enquiry": "rfq.view",
  "Purchase order": "po.view",
  "Site receipt": "grn.view",
};

/** Keeps only the traced documents this actor may open, so related-document links never lead to a 403. */
export function visibleTraced(actor: Actor, docs: TracedDoc[]): TracedDoc[] {
  return docs.filter((d) => can(actor, VIEW_PERMISSION[d.type]!));
}
