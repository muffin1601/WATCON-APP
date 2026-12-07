// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";
import { type Priority, type TaskActivityAction, type TaskStatus } from "@/lib/enums";
export type TaskListRow = {
    id: string;
    code: string;
    title: string;
    description: string | null;
    status: TaskStatus;
    priority: Priority;
    progress: number;
    startDate: Date | null;
    dueDate: Date | null;
    createdAt: Date;
    updatedAt: Date;
    completedAt: Date | null;
    project: { id: string; code: string; name: string };
    owner: { id: string; fullName: string } | null;
    departments: { department: { id: string; name: string } }[];
    assignees: { user: { id: string; fullName: string } }[];
};

export interface Api {
  listTasks(actor: Actor, rawQuery: unknown): Promise<{
    rows: {
        id: string;
        description: string | null;
        createdAt: Date;
        updatedAt: Date;
        departments: {
            department: {
                id: string;
                name: string;
            };
        }[];
        project: {
            id: string;
            name: string;
            code: string;
        };
        code: string;
        assignees: {
            user: {
                id: string;
                fullName: string;
            };
        }[];
        startDate: Date | null;
        priority: import("@/lib/enums").Priority;
        status: import("@/lib/enums").TaskStatus;
        title: string;
        dueDate: Date | null;
        progress: number;
        completedAt: Date | null;
        owner: {
            id: string;
            fullName: string;
        } | null;
    }[];
    total: number;
    page: number;
    pageSize: number;
    query: {
        sort: "createdAt" | "updatedAt" | "department" | "project" | "code" | "priority" | "status" | "title" | "dueDate" | "assignee";
        dir: "desc" | "asc";
        page: number;
        pageSize: number;
        q?: string | undefined;
        projectId?: string | undefined;
        departmentId?: string | undefined;
        assigneeId?: string | undefined;
        status?: ("COMPLETED" | "CANCELLED" | "TODO" | "IN_PROGRESS" | "BLOCKED")[] | undefined;
        priority?: ("LOW" | "MEDIUM" | "HIGH" | "CRITICAL")[] | undefined;
        createdFrom?: string | undefined;
        createdTo?: string | undefined;
        dueFrom?: string | undefined;
        dueTo?: string | undefined;
        overdue?: "1" | undefined;
        assigned?: "assigned" | "unassigned" | undefined;
        mine?: "1" | undefined;
    };
}>;
  getTask(actor: Actor, id: string): Promise<{
    task: {
        comments: ({
            author: {
                id: string;
                fullName: string;
            };
        } & {
            id: string;
            createdAt: Date;
            body: string;
            authorId: string;
            taskId: string;
        })[];
        departments: ({
            department: {
                id: string;
                name: string;
                status: import("@/lib/enums").RecordStatus;
            };
        } & {
            assignedAt: Date;
            taskId: string;
            departmentId: string;
        })[];
        project: {
            id: string;
            name: string;
            code: string;
            archivedAt: Date | null;
        };
        assignees: ({
            user: {
                id: string;
                status: import("@/lib/enums").AccountStatus;
                fullName: string;
                whatsappNumber: string | null;
                designation: string | null;
            };
        } & {
            userId: string;
            assignedById: string | null;
            assignedAt: Date;
            taskId: string;
        })[];
        createdBy: {
            id: string;
            fullName: string;
        };
        owner: {
            id: string;
            fullName: string;
        } | null;
        activity: ({
            actor: {
                id: string;
                fullName: string;
            };
        } & {
            id: string;
            createdAt: Date;
            action: TaskActivityAction;
            actorId: string;
            taskId: string;
            fromValue: import("@/lib/json").JsonValue | null;
            toValue: import("@/lib/json").JsonValue | null;
        })[];
    } & {
        id: string;
        organizationId: string;
        description: string | null;
        createdAt: Date;
        updatedAt: Date;
        code: string;
        createdById: string;
        ownerId: string | null;
        startDate: Date | null;
        priority: import("@/lib/enums").Priority;
        status: import("@/lib/enums").TaskStatus;
        projectId: string;
        version: number;
        title: string;
        dueDate: Date | null;
        progress: number;
        completedAt: Date | null;
        departmentSortKey: string | null;
        assigneeSortKey: string | null;
    };
    capabilities: {
        canEdit: boolean;
        canUpdateProgress: boolean;
        canCancel: boolean;
        canComment: boolean;
        isAssignee: boolean;
    };
}>;
  createTask(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string;
    ownerId: string | null;
    startDate: Date | null;
    priority: import("@/lib/enums").Priority;
    status: import("@/lib/enums").TaskStatus;
    projectId: string;
    version: number;
    title: string;
    dueDate: Date | null;
    progress: number;
    completedAt: Date | null;
    departmentSortKey: string | null;
    assigneeSortKey: string | null;
}>;
  updateTask(actor: Actor, id: string, input: {
    version: number;
    data: unknown;
}): Promise<{
    id: string;
    organizationId: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string;
    ownerId: string | null;
    startDate: Date | null;
    priority: import("@/lib/enums").Priority;
    status: import("@/lib/enums").TaskStatus;
    projectId: string;
    version: number;
    title: string;
    dueDate: Date | null;
    progress: number;
    completedAt: Date | null;
    departmentSortKey: string | null;
    assigneeSortKey: string | null;
}>;
  updateTaskProgress(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string;
    ownerId: string | null;
    startDate: Date | null;
    priority: import("@/lib/enums").Priority;
    status: import("@/lib/enums").TaskStatus;
    projectId: string;
    version: number;
    title: string;
    dueDate: Date | null;
    progress: number;
    completedAt: Date | null;
    departmentSortKey: string | null;
    assigneeSortKey: string | null;
}>;
  addComment(actor: Actor, input: unknown): Promise<{
    id: string;
    createdAt: Date;
    body: string;
    authorId: string;
    taskId: string;
}>;
}
