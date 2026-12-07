// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";

export interface Api {
  getDashboard(actor: Actor): Promise<{
    metrics: {
        totalProjects: number;
        activeProjects: number;
        completedProjects: number;
        totalTasks: number;
        pendingTasks: number;
        inProgressTasks: number;
        completedTasks: number;
        overdueTasks: number;
        totalDepartments: number;
        totalMembers: number | null;
    };
    recentProjects: {
        counts: import("@/modules/projects/service").TaskCounts;
        id: string;
        name: string;
        updatedAt: Date;
        code: string;
        siteAddress: string;
        status: import("@/lib/enums").ProjectStatus;
    }[];
    myTasks: {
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
    overdueTasks: {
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
    activity: ({
        task: {
            id: string;
            project: {
                name: string;
            };
            code: string;
            title: string;
        };
        actor: {
            fullName: string;
        };
    } & {
        id: string;
        createdAt: Date;
        action: import("@/lib/enums").TaskActivityAction;
        actorId: string;
        taskId: string;
        fromValue: import("@/lib/json").JsonValue | null;
        toValue: import("@/lib/json").JsonValue | null;
    })[];
    quickActions: {
        createProject: boolean;
        createTask: boolean;
        addDepartment: boolean;
        addMember: boolean;
    };
}>;
}
