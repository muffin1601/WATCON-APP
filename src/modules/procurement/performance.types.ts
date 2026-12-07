// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of performance.
export type SupplierPerf = {
    partyId: string;
    receipts: number;
    onTime: number;
    onTimePct: number | null;
    received: string;
    rejected: string;
    rejectionPct: number | null;
    poCount: number;
    poValue: string;
};

export interface Api {
  supplierPerformance(organizationId: string, partyIds?: string[]): Promise<Map<string, SupplierPerf>>;
}
