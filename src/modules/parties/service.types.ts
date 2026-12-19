// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";
export type PartyOption = {
    id: string;
    code: string;
    name: string;
    gstin: string | null;
    stateCode: string | null;
    paymentTermsDays: number | null;
    tdsSection: string | null;
    tdsRate: string | null;
    status: string;
    /** Active billing / delivery addresses (clients only; empty for suppliers). */
    addresses: import("./addresses").PartyAddress[];
};

export interface Api {
  partyCapabilities(actor: Actor): {
    canView: boolean;
    canManage: boolean;
};
  listParties(actor: Actor, raw: unknown): Promise<{
    rows: {
        id: string;
        name: string;
        code: string;
        status: import("@/lib/enums").RecordStatus;
        phone: string | null;
        gstin: string | null;
        stateCode: string | null;
        isClient: boolean;
        isSupplier: boolean;
        city: string | null;
        contactPerson: string | null;
        paymentTermsDays: number | null;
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
        type?: "supplier" | "client" | undefined;
        status?: "ACTIVE" | "INACTIVE" | undefined;
    };
}>;
  partyOptions(actor: Actor, kind: "client" | "supplier" | "any"): Promise<PartyOption[]>;
  getParty(actor: Actor, id: string): Promise<{
    creditLimit: string | null;
    /** The client's address book, inactive addresses included. */
    addresses: import("./addresses").PartyAddress[];
    tdsRate: string | null;
    capabilities: {
        canView: boolean;
        canManage: boolean;
    };
    createdBy: {
        fullName: string;
    } | null;
    id: string;
    organizationId: string;
    name: string;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
    legalName: string | null;
    address: string | null;
    phone: string | null;
    email: string | null;
    whatsappNumber: string | null;
    bankName: string | null;
    gstin: string | null;
    pan: string | null;
    stateCode: string | null;
    notes: string | null;
    isClient: boolean;
    isSupplier: boolean;
    city: string | null;
    pincode: string | null;
    contactPerson: string | null;
    paymentTermsDays: number | null;
    tdsSection: string | null;
    bankAccount: string | null;
    ifsc: string | null;
}>;
  createParty(actor: Actor, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
    legalName: string | null;
    address: string | null;
    phone: string | null;
    email: string | null;
    whatsappNumber: string | null;
    bankName: string | null;
    gstin: string | null;
    pan: string | null;
    stateCode: string | null;
    notes: string | null;
    creditLimit: import("decimal.js").default | null;
    tdsRate: import("decimal.js").default | null;
    isClient: boolean;
    isSupplier: boolean;
    city: string | null;
    pincode: string | null;
    contactPerson: string | null;
    paymentTermsDays: number | null;
    tdsSection: string | null;
    bankAccount: string | null;
    ifsc: string | null;
}>;
  updateParty(actor: Actor, id: string, input: unknown): Promise<{
    id: string;
    organizationId: string;
    name: string;
    createdAt: Date;
    updatedAt: Date;
    code: string;
    createdById: string | null;
    status: import("@/lib/enums").RecordStatus;
    legalName: string | null;
    address: string | null;
    phone: string | null;
    email: string | null;
    whatsappNumber: string | null;
    bankName: string | null;
    gstin: string | null;
    pan: string | null;
    stateCode: string | null;
    notes: string | null;
    creditLimit: import("decimal.js").default | null;
    tdsRate: import("decimal.js").default | null;
    isClient: boolean;
    isSupplier: boolean;
    city: string | null;
    pincode: string | null;
    contactPerson: string | null;
    paymentTermsDays: number | null;
    tdsSection: string | null;
    bankAccount: string | null;
    ifsc: string | null;
}>;
  partyAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
}
