// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of integrity.
export type IntegrityIssue = {
    code: string;
    severity: "error" | "warning";
    detail: string;
    ref: Record<string, string | null>;
};

export interface Api {
  inventoryIntegrityReport(organizationId: string): Promise<{
    organizationId: string;
    errors: number;
    warnings: number;
    issues: IntegrityIssue[];
}>;
}
