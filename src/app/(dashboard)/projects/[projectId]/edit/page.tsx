import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ProjectForm } from "@/components/projects/project-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePagePermission } from "@/lib/auth/session";
import { NotFoundError } from "@/lib/errors";
import { fromDbDate } from "@/lib/validations/common";
import { partyOptions } from "@/modules/parties/service";
import { getProject } from "@/modules/projects/service";

export const metadata: Metadata = { title: "Edit project" };

export default async function EditProjectPage({ params }: PageProps<"/projects/[projectId]/edit">) {
  const { projectId } = await params;
  const user = await requirePagePermission("projects.edit");
  const data = await getProject(user, projectId).catch((e) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  if (!data.capabilities.canEdit) redirect(`/projects/${projectId}`);
  const { project } = data;
  const clients = await partyOptions(user, "client");
  return (
    <>
      <PageHeader title={`Edit ${project.name}`} breadcrumbs={[{ label: "Projects", href: "/projects" }, { label: project.code, href: `/projects/${project.id}` }, { label: "Edit" }]} />
      <ProjectForm
        projectId={project.id}
        clients={clients.filter((c) => c.status === "ACTIVE" || c.id === project.clientId)}
        code={project.code}
        defaults={{
          name: project.name,
          siteAddress: project.siteAddress,
          description: project.description,
          startDate: fromDbDate(project.startDate),
          expectedCompletionDate: fromDbDate(project.expectedCompletionDate),
          priority: project.priority,
          status: project.status,
          managerId: project.managerId,
          clientId: project.clientId,
          memberIds: project.members.map((m) => m.userId),
        }}
      />
    </>
  );
}
