// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";
import { type AccountStatus } from "@/lib/enums";
export type DeliveryProgress = { progress: number; orderValue: string; deliveredValue: string };
export type TaskCounts = {
    total: number;
    completed: number;
    cancelled: number;
    open: number;
    progress: number;
    taskProgress: number;
    progressBasis: "delivery" | "tasks";
    delivery: DeliveryProgress | null;
};
export type ProjectCapabilities = {
    canEdit: boolean;
    canArchive: boolean;
    canPostStatus: boolean;
    canCreateTask: boolean;
    canReport: boolean;
};

export interface Api {
  projectTeam(actor: Actor, projectId: string): Promise<{
    manager: { id: string; fullName: string; designation: string | null; role: { name: string } } | null;
    members: { addedAt: Date; user: { id: string; fullName: string; designation: string | null; employeeCode: string; status: AccountStatus; role: { name: string } } }[];
  }>;
  taskCountsByProject(actor: Actor, projectIds: string[]): Promise<Map<string, TaskCounts>>;
  listProjects(actor: Actor, rawQuery: unknown): Promise<{
    rows: {
        counts: TaskCounts;
        id: string;
        name: string;
        updatedAt: Date;
        code: string;
        siteAddress: string;
        priority: import("@/lib/enums").Priority;
        status: import("@/lib/enums").ProjectStatus;
        archivedAt: Date | null;
        manager: {
            id: string;
            fullName: string;
        } | null;
    }[];
    total: number;
    page: number;
    pageSize: number;
    query: {
        sort: "name" | "createdAt" | "updatedAt" | "code" | "startDate" | "status";
        dir: "desc" | "asc";
        page: number;
        pageSize: number;
        q?: string | undefined;
        status?: "PLANNING" | "ACTIVE" | "ON_HOLD" | "COMPLETED" | "CANCELLED" | undefined;
        archived?: "include" | "only" | undefined;
        from?: string | undefined;
        to?: string | undefined;
    };
}>;
  getProject(actor: Actor, id: string): Promise<{
    project: {
        members: ({
            user: {
                id: string;
                employeeCode: string;
                fullName: string;
                designation: string | null;
            };
        } & {
            userId: string;
            projectId: string;
            addedAt: Date;
        })[];
        manager: {
            id: string;
            fullName: string;
            designation: string | null;
        } | null;
        client: { id: string; name: string } | null;
        createdBy: {
            id: string;
            fullName: string;
        };
        archivedBy: {
            id: string;
            fullName: string;
        } | null;
        statusUpdates: ({
            author: {
                id: string;
                fullName: string;
            };
        } & {
            id: string;
            createdAt: Date;
            projectId: string;
            body: string;
            authorId: string;
        })[];
    } & {
        id: string;
        organizationId: string;
        name: string;
        description: string;
        createdAt: Date;
        updatedAt: Date;
        code: string;
        createdById: string;
        managerId: string | null;
        clientId: string | null;
        siteAddress: string;
        startDate: Date | null;
        expectedCompletionDate: Date | null;
        priority: import("@/lib/enums").Priority;
        status: import("@/lib/enums").ProjectStatus;
        archivedAt: Date | null;
        archivedById: string | null;
    };
    counts: TaskCounts;
    capabilities: ProjectCapabilities;
}>;
  listProjectOptions(actor: Actor, opts?: {
    forTaskCreation?: boolean;
}): Promise<{
    id: string;
    name: string;
    code: string;
    clientId: string | null;
}[]>;
  createProject(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string;
    managerId: string | null;
        clientId: string | null;
    siteAddress: string;
    startDate: Date | null;
    expectedCompletionDate: Date | null;
    priority: import("@/lib/enums").Priority;
    status: import("@/lib/enums").ProjectStatus;
    archivedAt: Date | null;
    archivedById: string | null;
}>;
  updateProject(actor: Actor, id: string, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string;
    managerId: string | null;
        clientId: string | null;
    siteAddress: string;
    startDate: Date | null;
    expectedCompletionDate: Date | null;
    priority: import("@/lib/enums").Priority;
    status: import("@/lib/enums").ProjectStatus;
    archivedAt: Date | null;
    archivedById: string | null;
}>;
  setProjectArchived(actor: Actor, id: string, archived: boolean): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string;
    managerId: string | null;
        clientId: string | null;
    siteAddress: string;
    startDate: Date | null;
    expectedCompletionDate: Date | null;
    priority: import("@/lib/enums").Priority;
    status: import("@/lib/enums").ProjectStatus;
    archivedAt: Date | null;
    archivedById: string | null;
}>;
  addStatusUpdate(actor: Actor, input: unknown): Promise<{
    id: string;
    createdAt: Date;
    projectId: string;
    body: string;
    authorId: string;
}>;
  listStatusUpdates(actor: Actor, projectId: string, page?: number, pageSize?: number): Promise<{
    rows: ({
        author: {
            id: string;
            fullName: string;
        };
    } & {
        id: string;
        createdAt: Date;
        projectId: string;
        body: string;
        authorId: string;
    })[];
    total: number;
    page: number;
    pageSize: number;
}>;
  projectActivity(actor: Actor, projectId: string, limit?: number): Promise<{
    id: string;
    at: Date;
    actor: string;
    text: string;
    href?: string;
}[]>;
}
