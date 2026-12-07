import "server-only";
import { createHash } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { adminDb } from "./admin";
import { TOP } from "./paths";

/**
 * Firestore sliding-window rate limiter shared by every app instance (re-exported by `lib/auth/rate-limit.ts`).
 *
 * One document per key: `rateLimits/{sha256(key)}` = { hits: Timestamp[] } (pruned to the
 * window, capped). The raw key (it contains emails / IPs) is never stored — only its hash.
 * `reserveAttempt` records-then-counts inside a transaction, so parallel requests cannot
 * all slip through a check-then-record gap.
 */
const MAX_KEPT = 200;
const refFor = (key: string) => adminDb().collection(TOP.rateLimits).doc(createHash("sha256").update(key).digest("hex"));

function inWindow(hits: unknown, windowMs: number, now: number): number[] {
  const since = now - windowMs;
  return (Array.isArray(hits) ? hits : [])
    .map((h) => (h instanceof Timestamp ? h.toMillis() : typeof h === "number" ? h : 0))
    .filter((t) => t >= since);
}

export async function isRateLimited(key: string, limit: number, windowMs: number): Promise<boolean> {
  const snap = await refFor(key).get();
  return inWindow(snap.get("hits"), windowMs, Date.now()).length >= limit;
}

/** Records an attempt FIRST, then counts it; true when the attempt exceeds the limit. */
export async function reserveAttempt(key: string, limit: number, windowMs: number): Promise<boolean> {
  const r = refFor(key);
  return adminDb().runTransaction(async (tx) => {
    const now = Date.now();
    const snap = await tx.get(r);
    // Keep a day of history so callers with different windows on the same key still work.
    const kept = inWindow(snap.get("hits"), 24 * 3600_000, now).slice(-MAX_KEPT + 1);
    kept.push(now);
    tx.set(r, { hits: kept.map((t) => Timestamp.fromMillis(t)), updatedAt: Timestamp.fromMillis(now) });
    return kept.filter((t) => t >= now - windowMs).length > limit;
  });
}

export async function recordRateLimitHit(key: string): Promise<void> {
  await reserveAttempt(key, Number.MAX_SAFE_INTEGER, 1);
}

export async function clearRateLimit(key: string): Promise<void> {
  await refFor(key).delete();
}
