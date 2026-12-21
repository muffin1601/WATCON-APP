import type { Metadata } from "next";
import { ProjectForm } from "@/components/projects/project-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePagePermission } from "@/lib/auth/session";
import { partyOptions } from "@/modules/parties/service";

export const metadata: Metadata = { title: "Create project" };

export default async function NewProjectPage() {
  const user = await requirePagePermission("projects.create");
  const clients = await partyOptions(user, "client");
  return (
    <>
      <PageHeader title="Create new project" description="Register a new company site." breadcrumbs={[{ label: "Projects", href: "/projects" }, { label: "New" }]} />
      <ProjectForm clients={clients.filter((c) => c.status === "ACTIVE")} />
    </>
  );
}
