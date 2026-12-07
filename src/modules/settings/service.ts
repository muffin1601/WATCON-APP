import "server-only";

/** Company profile, roles & permissions, audit log (Firestore). */
export * from "./service.shared";
export { getOrganization, updateCompany, getRoleMatrix, updateRolePermissions, listAuditLogs } from "./settings.fs";
