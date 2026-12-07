// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";

export interface Api {
  listMembers(actor: Actor, rawQuery: unknown): Promise<{
    rows: {
        activeTasks: number;
        completedTasks: number;
        role: {
            key: import("@/lib/enums").RoleKey;
            name: string;
        };
        id: string;
        status: import("@/lib/enums").AccountStatus;
        phone: string | null;
        email: string;
        employeeCode: string;
        fullName: string;
        designation: string | null;
        primaryDepartment: {
            id: string;
            name: string;
        } | null;
        departmentMembership: {
            department: {
                id: string;
                name: string;
            };
        }[];
    }[];
    total: number;
    page: number;
    pageSize: number;
    query: {
        sort: "createdAt" | "employeeCode" | "fullName" | "joiningDate";
        dir: "desc" | "asc";
        page: number;
        pageSize: number;
        q?: string | undefined;
        departmentId?: string | undefined;
        role?: "SUPER_ADMIN" | "ADMIN" | "USER" | "PROJECT_MANAGER" | "SITE_ENGINEER" | "PURCHASE" | "STOREKEEPER" | "ACCOUNTS" | "VIEWER" | undefined;
        status?: "ACTIVE" | "INACTIVE" | undefined;
    };
}>;
  getMember(actor: Actor, id: string): Promise<{
    member: {
        role: {
            key: import("@/lib/enums").RoleKey;
            name: string;
        };
        id: string;
        createdAt: Date;
        updatedAt: Date;
        status: import("@/lib/enums").AccountStatus;
        phone: string | null;
        email: string;
        employeeCode: string;
        username: string;
        fullName: string;
        whatsappNumber: string | null;
        designation: string | null;
        joiningDate: Date | null;
        primaryDepartmentId: string | null;
        lastLoginAt: Date | null;
        primaryDepartment: {
            id: string;
            name: string;
        } | null;
        departmentMembership: {
            department: {
                id: string;
                name: string;
                code: string;
                status: import("@/lib/enums").RecordStatus;
            };
            joinedAt: Date;
        }[];
    };
    counts: {
        total: number;
        pending: number;
        completed: number;
        overdue: number;
    };
    projects: {
        id: string;
        name: string;
        code: string;
        status: import("@/lib/enums").ProjectStatus;
    }[];
    capabilities: {
        canEdit: boolean;
        canChangeStatus: boolean;
        canResetAccess: boolean;
        canReport: boolean;
        isSelf: boolean;
    };
}>;
  listMemberOptions(actor: Actor): Promise<{
    id: string;
    fullName: string;
    employeeCode: string;
    designation: string | null;
    departmentIds: string[];
}[]>;
  createMember(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    roleId: string;
    createdById: string | null;
    status: import("@/lib/enums").AccountStatus;
    phone: string | null;
    email: string;
    employeeCode: string;
    username: string;
    passwordHash: string;
    fullName: string;
    whatsappNumber: string | null;
    designation: string | null;
    joiningDate: Date | null;
    primaryDepartmentId: string | null;
    mustChangePassword: boolean;
    passwordChangedAt: Date | null;
    lastLoginAt: Date | null;
    mfaEnabled: boolean;
    mfaSecretEncrypted: string | null;
}>;
  updateMember(actor: Actor, id: string, input: unknown): Promise<{
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    roleId: string;
    createdById: string | null;
    status: import("@/lib/enums").AccountStatus;
    phone: string | null;
    email: string;
    employeeCode: string;
    username: string;
    passwordHash: string;
    fullName: string;
    whatsappNumber: string | null;
    designation: string | null;
    joiningDate: Date | null;
    primaryDepartmentId: string | null;
    mustChangePassword: boolean;
    passwordChangedAt: Date | null;
    lastLoginAt: Date | null;
    mfaEnabled: boolean;
    mfaSecretEncrypted: string | null;
}>;
  setMemberStatus(actor: Actor, id: string, status: "ACTIVE" | "INACTIVE"): Promise<{
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    roleId: string;
    createdById: string | null;
    status: import("@/lib/enums").AccountStatus;
    phone: string | null;
    email: string;
    employeeCode: string;
    username: string;
    passwordHash: string;
    fullName: string;
    whatsappNumber: string | null;
    designation: string | null;
    joiningDate: Date | null;
    primaryDepartmentId: string | null;
    mustChangePassword: boolean;
    passwordChangedAt: Date | null;
    lastLoginAt: Date | null;
    mfaEnabled: boolean;
    mfaSecretEncrypted: string | null;
}>;
  issueMemberResetLink(actor: Actor, id: string): Promise<string>;
  resetMemberPassword(actor: Actor, id: string, input: unknown): Promise<{
    id: string;
    organizationId: string;
    createdAt: Date;
    updatedAt: Date;
    roleId: string;
    createdById: string | null;
    status: import("@/lib/enums").AccountStatus;
    phone: string | null;
    email: string;
    employeeCode: string;
    username: string;
    passwordHash: string;
    fullName: string;
    whatsappNumber: string | null;
    designation: string | null;
    joiningDate: Date | null;
    primaryDepartmentId: string | null;
    mustChangePassword: boolean;
    passwordChangedAt: Date | null;
    lastLoginAt: Date | null;
    mfaEnabled: boolean;
    mfaSecretEncrypted: string | null;
}>;
}
