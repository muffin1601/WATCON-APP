import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ItemPageForm } from "@/components/inventory/item-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePagePermission } from "@/lib/auth/session";
import { orNotFound } from "@/lib/pages";
import { getItem, listItemCategories } from "@/modules/inventory/service";

export const metadata: Metadata = { title: "Edit item" };

export default async function EditItemPage({ params }: PageProps<"/items/[itemId]/edit">) {
  const { itemId } = await params;
  const user = await requirePagePermission("items.view");
  const { item, capabilities } = await orNotFound(getItem(user, itemId, {}));
  if (!capabilities.canManage) redirect(`/items/${itemId}`);
  const categories = await listItemCategories(user);

  return (
    <>
      <PageHeader title={`Edit ${item.name}`} description="Brands and photos are managed on the item page." breadcrumbs={[{ label: "Items", href: "/items" }, { label: item.code, href: `/items/${item.id}` }, { label: "Edit" }]} />
      <ItemPageForm item={item} categories={categories} />
    </>
  );
}
