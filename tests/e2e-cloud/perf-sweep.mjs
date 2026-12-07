// Usage: BASE_URL=… E2E_USER=… E2E_PASS=… VERCEL_BYPASS_SECRET=… node tests/e2e-cloud/perf-sweep.mjs
// Authenticated GET timings (server render, from this machine) for the main screens: cold-ish 1st vs warm median of 5.
import { chromium } from "@playwright/test";
const base = process.env.BASE_URL; const b = await chromium.launch(); const ctx = await b.newContext(); const p = await ctx.newPage();
if (process.env.VERCEL_BYPASS_SECRET) await p.goto(`${base}/login?x-vercel-protection-bypass=${process.env.VERCEL_BYPASS_SECRET}&x-vercel-set-bypass-cookie=samesitenone`);
await p.goto(`${base}/login`); await p.getByLabel("Email or username").fill(process.env.E2E_USER); await p.getByLabel("Password", { exact: true }).fill(process.env.E2E_PASS);
const t0 = Date.now(); await p.getByRole("button", { name: "Sign in" }).click(); await p.waitForURL((u) => !u.pathname.startsWith("/login")); console.log(`login → dashboard: ${Date.now() - t0} ms`);
const routes = ["/dashboard", "/projects", "/sales-orders", "/purchase-orders", "/material-planning", "/stock", "/running-bills", "/payments", "/accounts", "/parties", "/items", "/tasks", "/reports"];
const rows = [];
for (const r of routes) { const ts = []; for (let i = 0; i < 6; i++) { const s = Date.now(); const res = await ctx.request.get(base + r); await res.body(); ts.push(Date.now() - s); if (res.status() >= 400) { ts.length = 0; ts.push(-res.status()); break; } } rows.push([r, ts[0], ts.slice(1).sort((a, c) => a - c)[Math.floor((ts.length - 1) / 2)] ?? ts[0]]); }
console.log("route".padEnd(22), "1st ms".padStart(8), "warm median ms".padStart(16)); for (const [r, a, m] of rows) console.log(r.padEnd(22), String(a).padStart(8), String(m).padStart(16));
await b.close();
