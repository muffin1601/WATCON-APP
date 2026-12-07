import { buildTaskSummary } from "@/lib/whatsapp";
import type { ReportData } from "./service.types";

export const REPORT_TYPES = ["task", "project", "department", "member", "global"] as const;

export function reportWhatsAppText(report: ReportData): string {
  return buildTaskSummary({
    heading: `${report.organization.name} — ${report.title}`,
    subheading: report.subject,
    tasks: report.tasks,
    showProject: report.type !== "project",
    showAssignees: report.type !== "member",
    footer: `Generated ${report.generatedAt.toISOString().slice(0, 10).split("-").reverse().join("/")} by ${report.generatedBy}`,
  });
}
