/**
 * Calls the app's job endpoint (POST /api/internal/jobs/{job}). The business rules (who gets reminded, what
 * reconciliation checks) live in the Next.js code base; Cloud Functions only owns the SCHEDULE, the retry and
 * the transport. The period is derived from the scheduled time, so a retried delivery asks for the SAME run
 * and the app answers "already-done" instead of repeating it.
 */
export function istDay(scheduleTime: string | undefined, now = Date.now()): string {
  const t = scheduleTime ? Date.parse(scheduleTime) : now;
  return new Date((Number.isFinite(t) ? t : now) + 5.5 * 3600_000).toISOString().slice(0, 10);
}

export async function callAppJob(baseUrl: string, secret: string, job: string, period: string, fetchImpl: typeof fetch = fetch, protectionBypass = ""): Promise<unknown> {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/internal/jobs/${job}`;
  const res = await fetchImpl(url, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", ...(protectionBypass ? { "x-vercel-protection-bypass": protectionBypass } : {}) }, body: JSON.stringify({ period }), signal: AbortSignal.timeout(280_000) });
  const text = await res.text();
  // 5xx / network → throw so Cloud Scheduler retries; the app's job lease + DONE marker make that safe.
  if (!res.ok) throw new Error(`job ${job} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}
