import "server-only";
import type { Actor } from "@/lib/permissions/definitions";
import { listApprovals, listSoAmendmentRequests } from "./workspace.fs";

export { listApprovals, listSoAmendmentRequests };

/**
 * Cross-module approvals inbox. A row is "yours" when you hold the approving permission and
 * separation of duties allows you to act (you did not create / submit it). Rows you created
 * or submitted are listed separately as "waiting for others". The approving action itself is
 * always re-checked by the owning module.
 */
export type ApprovalItem = {
  kind: ApprovalKind;
  kindLabel: string;
  action: string;
  id: string;
  number: string;
  href: string;
  project: { id: string; code: string; name: string } | null;
  party: string | null;
  amount: string | null;
  waitingSince: string;
  requestedBy: string | null;
  mine: boolean;
  blockedReason: string | null;
};

export type ApprovalKind = "pr" | "po" | "rfq" | "grn" | "bill" | "cpo" | "so" | "rabill";


/** Count of items the actor can act on now (for badges / dashboard). */
export async function countMyApprovals(actor: Actor): Promise<number> {
  const [items, amendments] = await Promise.all([listApprovals(actor), listSoAmendmentRequests(actor)]);
  return items.filter((i) => i.mine).length + amendments.filter((a) => a.mine).length;
}

export type AmendmentRequestItem = {
  id: string;
  requestNo: string;
  soId: string;
  soNumber: string;
  href: string;
  project: { id: string; code: string; name: string };
  reason: string;
  requestedBy: string;
  requestedAt: string;
  mine: boolean;
};
