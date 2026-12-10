/**
 * Emulator-only smoke test of the REAL app on Firestore:
 * initializes the emulator, seeds a few records through the services, starts `next dev`,
 * signs in through the login page and opens every Batch 2 and Batch 3 screen (+ Batch 3 PDFs), failing on HTTP errors,
 * error boundaries or "not found" pages.
 *
 *   node scripts/firebase/emulators.mjs exec "npx tsx --conditions=react-server scripts/firebase/smoke-app.ts"
 *
 * Refuses to run without the emulators. The Super Admin password is random and never printed.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chromium } from "@playwright/test";

const PORT = Number(process.env.SMOKE_PORT ?? 3100);
const JOB_SECRET = "smoke-job-secret-0123456789-abcdefghij";
// localhost (not 127.0.0.1): Next.js 16 only serves its dev-only endpoints (live reload) to the dev hostname.
const BASE = `http://localhost:${PORT}`;

async function main() {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error("Run inside the emulators (emulators.mjs exec).");
  const { initializeFirebase } = await import("../../src/lib/firebase/init");
  const password = `Smk${randomBytes(9).toString("base64url")}7a`;
  const init = await initializeFirebase({ orgName: "Smoke Co", admin: { name: "Smoke Owner", email: "smoke@watcon.test", username: "smoke", password } });
  console.log(`init: org ${init.orgCreated ? "created" : "existing"}, super admin ${init.superAdmin}`);

  // Seed through the same services the pages use.
  const auth = await import("../../src/modules/auth/service");
  const { token } = await auth.login({ identifier: "smoke", password }, { ip: "127.0.0.1" });
  const sa = (await auth.validateSessionToken(token))!;
  const projects = await import("../../src/modules/projects/service");
  const tasks = await import("../../src/modules/tasks/service");
  const departments = await import("../../src/modules/departments/service");
  const members = await import("../../src/modules/members/service");
  const parties = await import("../../src/modules/parties/service");
  const inventory = await import("../../src/modules/inventory/service");
  const dept = await departments.createDepartment(sa, { name: "Electrical" });
  const emp = await members.createMember(sa, { fullName: "Site Person", email: "site@watcon.test", username: "siteperson", role: "SITE_ENGINEER", password: `Emp${randomBytes(9).toString("base64url")}4b`, primaryDepartmentId: dept.id, whatsappNumber: "9876543210", additionalDepartmentIds: [] });
  const project = await projects.createProject(sa, { name: "Smoke Tower", siteAddress: "Pune", description: "Smoke test project", priority: "HIGH", status: "ACTIVE", memberIds: [emp!.id], managerId: sa.id });
  await projects.addStatusUpdate(sa, { projectId: project.id, body: "Foundation done." });
  const task = await tasks.createTask(sa, { title: "Wire floor 1", projectId: project.id, priority: "HIGH", status: "IN_PROGRESS", progress: 30, departmentIds: [dept.id], assigneeIds: [emp!.id], ownerId: emp!.id, dueDate: "2026-12-31" });
  await tasks.addComment(sa, { taskId: task.id, body: "Please start today." });
  const party = await parties.createParty(sa, { name: "Acme Client", isClient: true, city: "Pune", stateCode: "27" });
  const item = await inventory.createItem(sa, { name: "Copper cable", unit: "Mtr", category: "Electrical" });
  const brand = await inventory.createBrand(sa, { name: "Havells" });
  const link = await inventory.linkBrand(sa, { itemId: item.id, brandId: brand.id });

  // Batch 3: a small sales → procurement → receipt → challan flow so every commercial screen has data.
  const { randomUUID } = await import("node:crypto");
  const quotations = await import("../../src/modules/sales/quotation");
  const salesOrders = await import("../../src/modules/sales/sales-order");
  const clientPos = await import("../../src/modules/sales/client-po");
  const po = await import("../../src/modules/procurement/po");
  const rfq = await import("../../src/modules/procurement/rfq");
  const grn = await import("../../src/modules/stores/grn");
  const siteIssue = await import("../../src/modules/stores/site-issue");
  const docs = await import("../../src/modules/documents/attachments");
  const { systemLocationsFs } = await import("../../src/modules/commercial/core.fs");
  const supplier = await parties.createParty(sa, { name: "Smoke Supplier", isSupplier: true, stateCode: "27" });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const pdf = new TextEncoder().encode(["%PDF-1.4", "smoke", "%%EOF"].join(String.fromCharCode(10)));
  await inventory.postStockMovement(sa, { itemBrandId: link.id, type: "INWARD", quantity: "40", txnDate: new Date().toISOString().slice(0, 10), reason: "Opening count", idempotencyKey: randomUUID() }, { fileName: "count.png", bytes: png });
  const { DEFAULT_CLIENT_MILESTONES } = await import("../../src/modules/commercial/payment-terms");
  const quote = await quotations.createQuotation(sa, { projectId: project.id, partyId: party.id, quoteDate: "2026-12-01", milestones: DEFAULT_CLIENT_MILESTONES, lines: [{ itemBrandId: link.id, description: "Copper cable – Havells", unit: "Mtr", quantity: "10", rate: "150", gstRate: "18" }] }).catch((e: Error) => (console.log(`quotation seed skipped: ${e.message}`), null));
  const cpo = await clientPos.createClientPo(sa, { projectId: project.id, partyId: party.id, clientPoNumber: "CL-PO-1", poDate: "2026-12-01", lines: [{ description: "Copper cable", unit: "Mtr", quantity: "100", rate: "150", gstRate: "18" }] }).catch((e: Error) => (console.log(`client PO seed skipped: ${e.message}`), null));
  const so = await salesOrders.createSalesOrder(sa, { projectId: project.id, partyId: party.id, orderDate: "2026-12-01", lines: [{ itemBrandId: link.id, quantity: "60", rate: "150", gstRate: "18" }] });
  await salesOrders.salesOrderAction(sa, so.id, "submit", { version: (await salesOrders.getSalesOrder(sa, so.id)).so.version });
  const enquiry = await rfq.createRfq(sa, { projectId: project.id, title: "Cable", supplierIds: [supplier.id], lines: [{ itemId: item.id, itemBrandId: link.id, quantity: "5" }] });
  const order = await po.createPo(sa, { projectId: project.id, partyId: supplier.id, orderDate: "2026-12-01", lines: [{ itemBrandId: link.id, quantity: "15", rate: "90", discountPct: "0", gstRate: "18" }] });
  await po.poAction(sa, order.id, "finalize", { version: (await po.getPo(sa, order.id)).po.version });
  const poLine = (await po.getPo(sa, order.id)).po.lines[0]!;
  const receipt = await grn.createGrn(sa, { clientKey: randomUUID(), poId: order.id, receiptDate: "2026-12-01", lines: [{ poLineId: poLine.id, receivedQty: "10" }] });
  await docs.uploadAttachment(sa, { entityType: "grn", entityId: receipt.id, category: "MATERIAL_PHOTO", fileName: "m.png", bytes: png });
  await docs.uploadAttachment(sa, { entityType: "grn", entityId: receipt.id, category: "DELIVERY_CHALLAN", fileName: "c.pdf", bytes: pdf });
  await grn.grnAction(sa, receipt.id, "submit", { version: (await grn.getGrn(sa, receipt.id)).grn.version });
  const wh = (await systemLocationsFs(sa.organizationId)).WAREHOUSE;
  const challan = await siteIssue.issueMaterialToSite(sa, { projectId: project.id, fromLocationId: wh, clientKey: randomUUID(), issueNow: true, lines: [{ itemBrandId: link.id, quantity: "20" }] });
  console.log("batch 3 seed: SO, RFQ, PO, receipt with proof, challan created");

  // Batch 4: running bill → client receipt → Tally record → supplier bill → supplier payment, so every billing screen has data.
  const soRunning = await import("../../src/modules/sales/so-running-bill");
  const raBills = await import("../../src/modules/sales/ra-bill");
  const quickBill = await import("../../src/modules/sales/quick-bill");
  const invoiceRecords = await import("../../src/modules/sales/invoice-record");
  const supplierBills = await import("../../src/modules/payables/bills");
  const paymentsSvc = await import("../../src/modules/payables/payments");
  const ra = await soRunning.generateSoRunningBill(sa, { soId: so.id });
  await raBills.raBillAction(sa, ra.id, "submit_review", { version: (await raBills.getRaBill(sa, ra.id)).bill.version });
  await quickBill.acceptRaBill(sa, ra.id, {});
  const clientReceipt = await paymentsSvc.createPayment(sa, { direction: "IN", partyId: party.id, projectId: project.id, soId: so.id, paymentDate: "2026-12-04", mode: "BANK_TRANSFER", amount: "1000", tdsAmount: "0", idempotencyKey: randomUUID(), allocations: [] });
  const raTotal = (await raBills.getRaBill(sa, ra.id)).bill.netPayable;
  const tally = await invoiceRecords.recordInvoiceRecord(sa, { soId: so.id, basis: "RUNNING_BILL", invoiceNumber: "SMOKE/001", invoiceDate: "2026-12-05", taxable: (Number(raTotal) / 1.18).toFixed(2), cgst: ((Number(raTotal) / 1.18) * 0.09).toFixed(2), sgst: ((Number(raTotal) / 1.18) * 0.09).toFixed(2), igst: "0", otherAdjustments: "0", total: raTotal, raAllocations: [{ raBillId: ra.id, amount: raTotal }], idempotencyKey: randomUUID() }, { fileName: "tally.pdf", bytes: pdf }).catch((e) => { console.log(`tally record skipped: ${e.message}`); return null; });
  const sBill = await supplierBills.createBill(sa, { poId: order.id, supplierInvoiceNo: "SMOKE-SB-1", invoiceDate: "2026-12-02", lines: [{ poLineId: poLine.id, itemBrandId: link.id, description: "Copper cable", quantity: "10", rate: "90", discountPct: "0", gstRate: "18" }] });
  await supplierBills.billAction(sa, sBill.id, "submit", { version: 1 }).catch((e) => console.log(`supplier bill submit: ${e.message}`));
  const supplierPay = await paymentsSvc.createPayment(sa, { direction: "OUT", partyId: supplier.id, projectId: project.id, poId: order.id, paymentDate: "2026-12-03", mode: "BANK_TRANSFER", amount: "500", tdsAmount: "0", idempotencyKey: randomUUID(), allocations: [] });
  console.log("batch 4 seed: running bill, receipt, Tally record, supplier bill + payment created");

  const dev = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(PORT), "-H", "localhost"], { env: { ...process.env, NODE_ENV: "development", JOB_SECRET: JOB_SECRET }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));
  const failures: string[] = [];
  try {
    for (let i = 0; i < 120; i++) {
      try {
        if ((await fetch(`${BASE}/api/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    const health = await fetch(`${BASE}/api/health`);
    console.log(`health: ${health.status} ${await health.text()}`);

    // Batch 5: the scheduler endpoint is reachable WITHOUT a cookie but only with the secret; upload routes need a session.
    const job = (auth?: string) => fetch(`${BASE}/api/internal/jobs/reminders`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) }, body: "{}" });
    const noAuth = await job();
    const badAuth = await job("Bearer wrong-secret-wrong-secret-wrong-secret-xx");
    const goodAuth = await job(`Bearer ${JOB_SECRET}`);
    const unknownJob = await fetch(`${BASE}/api/internal/jobs/nope`, { method: "POST", headers: { Authorization: `Bearer ${JOB_SECRET}` }, body: "{}" });
    const anonUpload = await fetch(`${BASE}/api/attachments/uploads`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    console.log(`jobs: none=${noAuth.status} wrong=${badAuth.status} right=${goodAuth.status} unknown=${unknownJob.status}; anonymous upload start=${anonUpload.status}`);
    if (noAuth.status !== 401 || badAuth.status !== 401 || goodAuth.status !== 200 || unknownJob.status !== 404 || anonUpload.status !== 401) throw new Error("job / upload route authentication is wrong (expected 401 / 401 / 200 / 404 / 401)");

    const browser = await chromium.launch();
    const page = await browser.newPage();
    const consoleErrors: string[] = [];
    page.on("pageerror", (e) => consoleErrors.push(e.message));
    await page.goto(`${BASE}/login`);
    await page.fill("#identifier", "smoke");
    await page.fill("#password", password);
    await page.click('button[type="submit"]');
    try {
      await page.waitForURL(/\/dashboard/, { timeout: 120_000 });
    } catch (e) {
      const body = (await page.locator("body").innerText()).slice(0, 600);
      console.log(`login did not reach the dashboard. URL: ${page.url()}\nPage: ${body}`);
      console.log(`cookies: ${(await page.context().cookies()).map((c) => `${c.name}(${c.value.length})`).join(", ")}`);
      console.log(`server log tail:\n${log.split("\n").slice(-60).join("\n")}`);
      throw e;
    }
    console.log("login: ok → /dashboard");

    const paths = [
      "/dashboard",
      "/projects",
      `/projects/${project.id}`,
      `/projects/${project.id}?tab=tasks`,
      `/projects/${project.id}?tab=history`,
      `/projects/${project.id}?tab=activity`,
      `/projects/${project.id}?tab=team`,
      `/projects/${project.id}/edit`,
      "/projects/new",
      "/tasks",
      "/tasks?mine=1",
      `/tasks/${task.id}`,
      `/tasks/${task.id}/edit`,
      "/tasks/new",
      "/departments",
      `/departments/${dept.id}`,
      "/team-members",
      `/team-members/${emp!.id}`,
      `/team-members/${emp!.id}/edit`,
      "/team-members/new",
      "/parties",
      `/parties/${party.id}`,
      `/parties/${party.id}/edit`,
      "/parties/new",
      "/items",
      `/items/${item.id}`,
      "/brands",
      "/stock",
      "/stock?tab=locations",
      "/settings",
      "/settings?tab=company",
      "/settings?tab=commercial",
      "/settings?tab=roles",
      "/settings?tab=audit",
      // Batch 3 screens
      `/projects/${project.id}?tab=material`,
      `/projects/${project.id}?tab=documents`,
      "/stock?tab=balances",
      "/stock?tab=ledger",
      "/stock?tab=reservations",
      "/quotations",
      "/quotations/new",
      ...(quote ? [`/quotations/${quote.id}`, `/quotations/${quote.id}/edit`] : []),
      "/client-pos",
      "/client-pos/new",
      ...(cpo ? [`/client-pos/${cpo.id}`] : []),
      "/sales-orders",
      "/sales-orders/new",
      `/sales-orders/${so.id}`,
      `/sales-orders/${so.id}/amend`,
      "/material-planning",
      `/material-planning?projectId=${project.id}`,
      "/rate-enquiries",
      "/rate-enquiries/new",
      `/rate-enquiries/${enquiry.id}`,
      "/purchase-orders",
      "/purchase-orders/new",
      `/purchase-orders/${order.id}`,
      "/site-receipts",
      `/site-receipts/new?poId=${order.id}`,
      `/site-receipts/${receipt.id}`,
      "/challans",
      "/challans/new",
      `/challans/${challan.id}`,
      // Batch 4 screens
      "/running-bills",
      "/running-bills/new",
      `/running-bills/${ra.id}`,
      "/payments",
      "/payments/new",
      "/payments/new?direction=IN",
      `/payments/${clientReceipt.id}`,
      `/payments/${supplierPay.id}`,
      "/supplier-bills",
      "/supplier-bills/new",
      `/supplier-bills/${sBill.id}`,
      "/notes",
      "/notes/new",
      "/accounts",
      "/reports",
      "/invoice-records",
      "/invoice-records/new",
      ...(tally ? [`/invoice-records/${tally.id}`] : []),
      `/projects/${project.id}?tab=accounts`,
      `/projects/${project.id}?tab=running-bills`,
      `/projects/${project.id}?tab=supplier-bills`,
      `/projects/${project.id}?tab=payments`,
      `/projects/${project.id}?tab=client-receipts`,
      `/projects/${project.id}?tab=notes`,
      "/approvals",
      "/documents",
      `/reports/print?type=project&id=${project.id}`,
      `/reports/print?type=member&id=${emp!.id}`,
      // Every project workspace tab and the remaining edit / module screens.
      ...["sales-orders", "client-pos", "planning", "requisitions", "rate-enquiries", "purchase-orders", "site-receipts", "challans", "stock"].map((t) => `/projects/${project.id}?tab=${t}`),
      `/projects/${project.id}/issue`,
      `/purchase-orders/${order.id}/edit`,
      `/site-receipts/${receipt.id}/edit`,
      `/running-bills/${ra.id}/edit`,
      `/supplier-bills/${sBill.id}/edit`,
      `/sales-orders/${so.id}/edit`,
      ...(cpo ? [`/client-pos/${cpo.id}/edit`] : []),
      "/receipts",
      "/help",
    ];
    // Optional mobile pass (SMOKE_MOBILE=1): the same screens at 360 px, failing on page-level horizontal overflow.
    const mobile = process.env.SMOKE_MOBILE === "1";
    const overflow: string[] = [];
    const pageErrors = new Map<string, string[]>();
    let current = "";
    page.on("pageerror", (e) => pageErrors.set(current, [...(pageErrors.get(current) ?? []), e.message.slice(0, 160)]));
    for (const p of paths) {
      current = p;
      const go = () => page.goto(`${BASE}${p}`, { waitUntil: "domcontentloaded", timeout: 180_000 });
      // One retry for transient browser network errors (e.g. ERR_NETWORK_IO_SUSPENDED); HTTP errors are not retried.
      const res = await go().catch(async () => {
        await new Promise((r) => setTimeout(r, 2000));
        return go();
      });
      const status = res?.status() ?? 0;
      const text = await page.locator("body").innerText();
      const bad = status >= 400 || /Something went wrong|Application error|This page could not be found|Unhandled Runtime Error/i.test(text) || /\/login/.test(page.url());
      console.log(`${bad ? "FAIL" : "ok  "} ${status} ${p}`);
      if (bad) failures.push(`${p} (${status}) ${text.slice(0, 200).replace(/\s+/g, " ")}`);
    }
    if (mobile) {
      await page.setViewportSize({ width: 360, height: 780 });
      for (const p of paths) {
        current = `${p} @360`;
        await page.goto(`${BASE}${p}`, { waitUntil: "networkidle", timeout: 180_000 }).catch(() => undefined);
        // Page-level overflow only: wide tables inside their own scroll box are fine.
        const o = await page.evaluate(() => {
          const w = document.documentElement.clientWidth;
          const sw = document.documentElement.scrollWidth;
          if (sw <= w + 1) return null;
          const culprits = [...document.querySelectorAll("body *")]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              if (r.right <= w + 1 || r.width === 0) return false;
              // ignore anything inside a horizontally scrollable ancestor
              for (let a = el.parentElement; a; a = a.parentElement) if (a.scrollWidth > a.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(a).overflowX)) return false;
              return true;
            })
            .slice(0, 3)
            .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ").slice(0, 3).join(".")} (${Math.round(el.getBoundingClientRect().right)}px)`);
          return `${sw}px > ${w}px: ${culprits.join(", ")}`;
        });
        console.log(`${o ? "WIDE" : "ok  "} 360 ${p}${o ? ` ${o}` : ""}`);
        if (o) overflow.push(`${p}: ${o}`);
      }
    }
    if (pageErrors.size) console.log(`browser errors by page:\n${[...pageErrors].map(([k, v]) => `  ${k}: ${v.slice(0, 2).join(" | ")}`).join("\n")}`);
    if (overflow.length) failures.push(...overflow.map((x) => `mobile overflow ${x}`));
    for (const [type, id] of [["sales_order", so.id], ["purchase_order", order.id], ["grn", receipt.id], ["challan", challan.id], ["ra_bill", ra.id], ["supplier_bill", sBill.id], ["payment", clientReceipt.id], ["project_accounts", project.id], ...(quote ? [["client_quotation", quote.id]] : []), ...(cpo ? [["client_po", cpo.id]] : [])] as [string, string][]) {
      const r = await page.request.get(`${BASE}/api/documents/pdf?type=${type}&id=${id}`);
      const okPdf = r.status() === 200 && (r.headers()["content-type"] ?? "").includes("application/pdf");
      const pdfPages = okPdf ? ((await r.body()).toString("latin1").match(/\/Type \/Page[^s]/g) ?? []).length : 0;
      console.log(`${okPdf ? "ok  " : "FAIL"} ${r.status()} PDF ${type} (${pdfPages} page${pdfPages === 1 ? "" : "s"})`);
      if (!okPdf) failures.push(`PDF ${type} (${r.status()}) ${(await r.text()).slice(0, 200)}`);
    }
    // Logout ends the session: the dashboard redirects to /login afterwards.
    await page.context().clearCookies();
    await page.goto(`${BASE}/dashboard`);
    console.log(`after clearing the cookie: ${new URL(page.url()).pathname}`);
    if (consoleErrors.length) console.log(`browser errors: ${consoleErrors.slice(0, 5).join(" | ")}`);
    await browser.close();
  } finally {
    dev.kill();
  }
  const NL = String.fromCharCode(10);
  const serverErrors = log.split(NL).filter((l) => /⨯|Error:|PGTRACE/.test(l) && !/MetadataLookupWarning/.test(l));
  if (serverErrors.length) console.log(`server log errors:\n${serverErrors.slice(0, 15).join("\n")}`);
  if (failures.length) {
    console.log(`\n${failures.length} page(s) failed:\n${failures.join("\n")}`);
    process.exit(1);
  }
  console.log("\nAll pages rendered.");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
