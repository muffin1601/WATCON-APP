// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";
import { type TaskListRow } from "@/modules/tasks/service";
import type { REPORT_TYPES } from "./service.shared";
export type ReportType = (typeof REPORT_TYPES)[number];
export type ReportData = {
    type: ReportType;
    title: string;
    subject: string;
    details: {
        label: string;
        value: string;
    }[];
    organization: {
        name: string;
        logoDataUrl: string | null;
        address: string | null;
    };
    generatedAt: Date;
    generatedBy: string;
    tasks: TaskListRow[];
    truncated: boolean;
    whatsappPhone: string | null;
    fileName: string;
};

export interface Api {
  getReport(actor: Actor & {
    fullName: string;
}, params: Record<string, string | string[] | undefined>): Promise<ReportData>;
  reportWhatsAppText(report: ReportData): string;
}
