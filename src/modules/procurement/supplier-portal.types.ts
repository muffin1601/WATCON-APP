// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of supplier-portal.


export interface Api {
  getPortalQuote(token: string): Promise<{
    company: {
        name: string;
        phone: string | null;
        email: string | null;
    };
    supplier: string;
    rfq: {
        number: string;
        title: string;
        project: string | null;
        responseDue: string | null;
        requiredBy: string | null;
        deliveryAddress: string | null;
        paymentTerms: string | null;
        freightTerms: string | null;
        taxTerms: string | null;
        specifications: string | null;
    };
    open: boolean;
    lines: {
        id: string;
        name: string;
        unit: string;
        quantity: string;
        requestedBrand: string | null;
        requestedBrandId: string | null;
        acceptableBrands: string | null;
        specifications: string | null;
        brands: {
            id: string;
            name: string;
        }[];
    }[];
    current: {
        number: string;
        revision: number;
        submittedAt: string;
        supplierRef: string;
        validUntil: string;
        deliveryDays: string;
        freight: string;
        freightGstRate: string;
        paymentTerms: string;
        advancePct: string;
        creditDays: string;
        warranty: string;
        remarks: string;
        lines: {
            rfqLineId: string | null;
            itemBrandId: string;
            quantity: string;
            rate: string;
            discountPct: string;
            gstRate: string;
            leadTimeDays: string;
            remarks: string;
            paymentTerms: string;
        }[];
    } | null;
} | null>;
  submitPortalQuote(token: string, input: unknown): Promise<{
    number: string;
    revision: number;
}>;
}
