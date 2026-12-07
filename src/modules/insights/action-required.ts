import "server-only";

/**
 * Project "Action required" (workflow v2 · Phase 9): one card per next job, each opening the records
 * it counts. Only cards the user may act on / see are returned; empty ones are kept (count 0) so the
 * layout is stable and "all clear" is visible.
 */
export type ActionCard = { key: string; label: string; count: number; amount?: string | null; detail: string; href: string; tone: "action" | "warn" | "bad" | "done" };

export { projectActionRequiredFs as projectActionRequired } from "./action-required.fs";
