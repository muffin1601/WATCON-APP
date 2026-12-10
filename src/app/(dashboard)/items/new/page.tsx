import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ItemPageForm } from "@/components/inventory/item-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePagePermission } from "@/lib/auth/session";
import { todayString } from "@/modules/inventory/serialize";
import { inventoryCapabilities, listBrandOptions, listItemCategories } from "@/modules/inventory/service";

export const metadata: Metadata = { title: "Add item" };

export default async function NewItemPage() {
  const user = await requirePagePermission("items.view");
  const caps = inventoryCapabilities(user);
  if (!caps.canManage) redirect("/items");
  const [categories, brands] = await Promise.all([listItemCategories(user), listBrandOptions(user)]);

  return (
    <>
      <PageHeader title="Add item" description="Details, tax, brands and photos — all in one place." breadcrumbs={[{ label: "Dashboard", href: "/dashboard" }, { label: "Items", href: "/items" }, { label: "Add item" }]} />
      <ItemPageForm canAdjust={caps.canAdjust} today={todayString()} categories={categories} brands={brands.map((b) => ({ id: b.id, name: b.name, status: b.status }))} />
    </>
  );
}
