import { beforeAll, describe, expect, it } from "vitest";
import { hasEmulators } from "./helpers";
import { freshInstall, memberSession, signIn } from "./fixtures";
import { setupCommercial } from "./commercial-fixtures";

/**
 * Global search (emulator): documents by number (full, partial prefix, digits only), clients / suppliers and
 * items by name — and nothing from a project or module the user may not see.
 */
describe.skipIf(!hasEmulators)("Global search (emulator)", async () => {
  const { globalSearch } = await import("@/modules/search/service.fs");
  const salesOrders = await import("@/modules/sales/sales-order");
  const { can } = await import("@/lib/permissions/definitions");

  let sa: Awaited<ReturnType<typeof signIn>>["user"];
  let soNumber = "";
  let soId = "";

  beforeAll(async () => {
    const install = await freshInstall();
    sa = (await signIn(install.admin.username, install.admin.password)).user;
    const c = await setupCommercial(sa);
    const so = await salesOrders.createSalesOrder(sa, { projectId: c.projectA.id, partyId: c.client.id, orderDate: "2026-12-01", lines: [{ itemBrandId: c.ib.cablePolycab, quantity: "10", rate: "100", gstRate: "18" }] });
    soId = so.id;
    soNumber = (await salesOrders.getSalesOrder(sa, so.id)).so.number;
  });

  it("finds a document by its full number, the start of it, and its digits alone", async () => {
    const digits = soNumber.split("/").pop()!.replace(/^0+/, "");
    for (const q of [soNumber, soNumber.slice(0, 3), digits, digits.padStart(2, "0")]) {
      const hits = await globalSearch(sa, q);
      expect(hits.some((h) => h.type === "document" && h.href === `/sales-orders/${soId}`), `query "${q}"`).toBe(true);
    }
  });

  it("finds clients / suppliers and items by name", async () => {
    const parties = await globalSearch(sa, "acme");
    expect(parties.some((h) => h.type === "party" && h.title === "Acme Builders")).toBe(true);
    const items = await globalSearch(sa, "copper");
    expect(items.some((h) => h.type === "item" && h.title === "Copper cable 2.5mm" && h.subtitle.includes("Polycab"))).toBe(true);
  });

  it("does not show documents of a project or module the user may not see", async () => {
    const emp = await memberSession(sa, "SITE_ENGINEER");
    const hits = await globalSearch(emp.user, soNumber);
    const mayView = can(emp.user, "so.view") && can(emp.user, "projects.view_all");
    expect(hits.some((h) => h.href === `/sales-orders/${soId}`)).toBe(mayView);
  });

  it("ignores one-letter queries; a single digit looks up document numbers only", async () => {
    expect(await globalSearch(sa, "S")).toEqual([]);
    const one = await globalSearch(sa, "1");
    expect(one.every((h) => h.type === "document")).toBe(true);
  });
});
