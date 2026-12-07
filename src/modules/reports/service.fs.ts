import "server-only";
import { z } from "zod";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { departmentsById, memberVisible, projectVisible, projectsById, usersById } from "@/lib/firebase/masters";
import { can } from "@/lib/permissions/definitions";
import { queryTasks, toListRow } from "@/modules/tasks/fs-query";
import { taskListQuerySchema, type TaskListQuery } from "@/modules/tasks/validation";
import { orgRecord } from "@/modules/settings/settings.fs";
import type { Api, ReportData } from "./service.types";
import { REPORT_TYPES } from "./service.shared";

/**
 * Task reports (print / PDF / CSV / WhatsApp share) on Firestore — same authorization as
 * the old PostgreSQL version: the subject must be visible, reports.view (or reports.own for the actor's
 * own list / a visible task), and the task list is always the actor's visible tasks.
 */
const reportParamsSchema = z.object({ type: z.enum(REPORT_TYPES), id: z.string().uuid().optional() });
const LIMIT = 2000;

export const getReport: Api["getReport"] = async (actor, params) => {
  const parsed = reportParamsSchema.safeParse({ type: params.type, id: params.id });
  if (!parsed.success) throw new ValidationError("Invalid report request.");
  const { type, id } = parsed.data;
  if (type !== "global" && !id) throw new ValidationError("Missing report subject.");
  const canView = can(actor, "reports.view");
  const canOwn = can(actor, "reports.own");
  if (!canView && !canOwn) throw new ForbiddenError();

  const org = await orgRecord(actor.organizationId);
  const base = { organization: { name: org.name, logoDataUrl: org.logoDataUrl, address: org.address }, generatedAt: new Date(), generatedBy: actor.fullName, type };
  let filter: Partial<TaskListQuery> & { taskId?: string } = {};
  let meta: Pick<ReportData, "title" | "subject" | "details" | "whatsappPhone" | "fileName">;
  const [projects, users, depts] = await Promise.all([projectsById(actor.organizationId), usersById(actor.organizationId), departmentsById(actor.organizationId)]);

  switch (type) {
    case "task": {
      const { rows } = await queryTasks(actor, {});
      const task = rows.find((t) => t.id === id);
      if (!task) throw new NotFoundError("Task");
      filter = { projectId: task.projectId, taskId: task.id };
      meta = { title: "Task Report", subject: `${task.code} — ${task.title}`, details: [{ label: "Project", value: projects.get(task.projectId)?.name ?? "" }], whatsappPhone: null, fileName: `task-${task.code}` };
      break;
    }
    case "project": {
      if (!canView) throw new ForbiddenError();
      const project = projects.get(id!);
      if (!project || !projectVisible(actor, project)) throw new NotFoundError("Project");
      filter = { projectId: project.id };
      meta = {
        title: "Project Task List",
        subject: `${project.name} (${project.code})`,
        details: [
          { label: "Site address", value: project.siteAddress },
          { label: "Status", value: project.status.replace("_", " ") },
          { label: "Project manager", value: (project.managerId && users.get(project.managerId)?.fullName) || "—" },
        ],
        whatsappPhone: null,
        fileName: `project-${project.code}-tasks`,
      };
      break;
    }
    case "department": {
      if (!canView) throw new ForbiddenError();
      const dept = depts.get(id!);
      if (!dept) throw new NotFoundError("Department");
      filter = { departmentId: dept.id };
      meta = { title: "Department Task List", subject: `${dept.name} (${dept.code})`, details: [{ label: "Department head", value: (dept.headId && users.get(dept.headId)?.fullName) || "—" }], whatsappPhone: null, fileName: `department-${dept.code}-tasks` };
      break;
    }
    case "member": {
      const isSelf = id === actor.id;
      if (!canView && !(isSelf && canOwn)) throw new ForbiddenError();
      const member = users.get(id!);
      if (!member || !memberVisible(actor, member)) throw new NotFoundError("Team member");
      filter = { assigneeId: member.id };
      meta = {
        title: "Team Member Task List",
        subject: `${member.fullName} (${member.employeeCode})`,
        details: [
          { label: "Designation", value: member.designation ?? "—" },
          { label: "Primary department", value: (member.primaryDepartmentId && depts.get(member.primaryDepartmentId)?.name) || "—" },
        ],
        whatsappPhone: member.whatsappNumber ?? member.phone ?? null,
        fileName: `member-${member.employeeCode}-tasks`,
      };
      break;
    }
    case "global": {
      if (!canView) throw new ForbiddenError();
      const query = taskListQuerySchema.parse(params);
      filter = query;
      const applied = Object.entries(query).filter(([k, v]) => v !== undefined && !["sort", "dir", "page", "pageSize"].includes(k)).length;
      meta = { title: "Task Register", subject: applied ? "Filtered task list" : "All accessible tasks", details: [], whatsappPhone: null, fileName: "task-register" };
      break;
    }
  }

  // Same order as PostgreSQL reports: due date (nulls last), then code.
  const { rows, ctx } = await queryTasks(actor, { ...filter, q: filter.q }, "dueDate", "asc");
  const tasks = (filter.taskId ? rows.filter((t) => t.id === filter.taskId) : rows).slice(0, LIMIT + 1);
  return { ...base, ...meta, tasks: tasks.slice(0, LIMIT).map((t) => toListRow(t, ctx)), truncated: tasks.length > LIMIT };
};
