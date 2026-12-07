import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { isJobName, runJobForAllOrgs } from "@/modules/jobs";

/**
 * POST /api/internal/jobs/{reminders|reconcile} — called ONLY by the scheduled Cloud Functions.
 *
 *  - Authenticated with a shared secret (`JOB_SECRET`, ≥ 32 chars, compared in constant time); no cookie,
 *    no user session. Without the secret configured the endpoint is closed (503).
 *  - Idempotent: each (job, org, period) runs once; duplicates and retries answer "already-done".
 *  - Not part of the UI; never linked, never cached.
 */
export const maxDuration = 300; // Vercel: reconciliation scans the ledgers (needs a plan that allows >60 s)

export async function POST(request: NextRequest, ctx: { params: Promise<{ job: string }> }) {
  const secret = process.env.JOB_SECRET ?? "";
  if (secret.length < 32) return NextResponse.json({ error: "Jobs are not configured" }, { status: 503 });
  const given = Buffer.from((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { job } = await ctx.params;
  if (!isJobName(job)) return NextResponse.json({ error: "Unknown job" }, { status: 404 });
  const body = (await request.json().catch(() => ({}))) as { period?: string };
  const period = typeof body.period === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.period) ? body.period : undefined;
  try {
    return NextResponse.json({ ok: true, job, results: await runJobForAllOrgs(job, period) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[job]", job, e instanceof Error ? e.message : e);
    return NextResponse.json({ ok: false, error: "Job failed" }, { status: 500 });
  }
}
