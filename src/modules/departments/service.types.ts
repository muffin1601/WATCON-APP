// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";

export interface Api {
  listDepartments(actor: Actor, rawQuery: unknown): Promise<{
    rows: {
        memberCount: number;
        taskCount: number;
        pendingCount: number;
        completedCount: number;
        id: string;
        name: string;
        description: string | null;
        _count: {
            members: number;
            tasks: number;
        };
        code: string;
        status: import("@/lib/enums").RecordStatus;
        head: {
            id: string;
            fullName: string;
        } | null;
    }[];
    total: number;
    page: number;
    pageSize: number;
    query: {
        sort: "name" | "createdAt" | "code";
        dir: "desc" | "asc";
        page: number;
        pageSize: number;
        q?: string | undefined;
        status?: "ACTIVE" | "INACTIVE" | undefined;
    };
}>;
  getDepartment(actor: Actor, id: string): Promise<{
    department: {
        _count: {
            members: number;
        };
        members: ({
            user: {
                id: string;
                status: import("@/lib/enums").AccountStatus;
                employeeCode: string;
                fullName: string;
                designation: string | null;
                primaryDepartmentId: string | null;
            };
        } & {
            userId: string;
            departmentId: string;
            joinedAt: Date;
        })[];
        head: {
            id: string;
            fullName: string;
            designation: string | null;
        } | null;
    } & {
        id: string;
        organizationId: string;
        name: string;
        description: string | null;
        createdAt: Date;
        updatedAt: Date;
        code: string;
        status: import("@/lib/enums").RecordStatus;
        headId: string | null;
    };
    counts: {
        total: number;
        pending: number;
        completed: number;
        overdue: number;
    };
    capabilities: {
        canManage: boolean;
        canReport: boolean;
    };
}>;
  listDepartmentOptions(actor: Actor, opts?: {
    activeOnly?: boolean;
}): Promise<{
    id: string;
    name: string;
    code: string;
    status: import("@/lib/enums").RecordStatus;
}[]>;
  createDepartment(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    status: import("@/lib/enums").RecordStatus;
    headId: string | null;
}>;
  updateDepartment(actor: Actor, id: string, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    status: import("@/lib/enums").RecordStatus;
    headId: string | null;
}>;
  setDepartmentStatus(actor: Actor, id: string, status: "ACTIVE" | "INACTIVE"): Promise<{
    id: string;
    organizationId: string;
    name: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    status: import("@/lib/enums").RecordStatus;
    headId: string | null;
}>;
  addDepartmentMember(actor: Actor, input: unknown): Promise<void>;
  removeDepartmentMember(actor: Actor, input: unknown): Promise<void>;
}
