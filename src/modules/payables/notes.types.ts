// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of notes.
// Runtime constants that lived in the old file (must exist in notes.shared.ts): noteSchema, noteListQuerySchema
import { z } from "zod";
import { type Actor } from "@/lib/permissions/definitions";
import type { EntityAccess } from "@/modules/documents/access";

export interface Api {
  createNote(actor: Actor, input: unknown): Promise<{
    number: string;
    id: string;
    organizationId: string;
    createdAt: Date;
    taxable: import("decimal.js").default;
    total: import("decimal.js").default;
    createdById: string;
    status: import("@/lib/enums").NoteStatus;
    projectId: string | null;
    version: number;
    gstRate: import("decimal.js").default;
    reason: string;
    taxAmount: import("decimal.js").default;
    partyId: string;
    taxMode: import("@/lib/enums").TaxMode;
    approvedById: string | null;
    approvedAt: Date | null;
    noteType: import("@/lib/enums").NoteType;
    partyRole: import("@/lib/enums").PartyRole;
    supplierBillId: string | null;
    clientInvoiceId: string | null;
    raBillId: string | null;
    financialYear: string | null;
    noteDate: Date;
    partyNoteRef: string | null;
}>;
  noteAction(actor: Actor, id: string, action: "approve" | "cancel", opts: {
    version: number;
    note?: string | null;
}): Promise<void>;
  listNotes(actor: Actor, raw: unknown): Promise<{
    total: number;
    page: number;
    pageSize: number;
    query: {
        page: number;
        pageSize: number;
        q?: string | undefined;
        partyRole?: "SUPPLIER" | undefined;
        status?: "CANCELLED" | "APPROVED" | "DRAFT" | undefined;
        projectId?: string | undefined;
    };
    drafts: number;
    rows: {
        id: string;
        number: string;
        noteType: import("@/lib/enums").NoteType;
        partyRole: import("@/lib/enums").PartyRole;
        noteDate: string;
        reason: string;
        total: string;
        status: import("@/lib/enums").NoteStatus;
        party: {
            id: string;
            name: string;
        };
        project: {
            id: string;
            code: string;
        } | null;
        against: {
            href: string;
            number: string;
        } | null;
    }[];
}>;
  getNote(actor: Actor, id: string): Promise<{
    note: {
        taxable: string;
        gstRate: string;
        taxAmount: string;
        total: string;
        project: {
            id: string;
            name: string;
            code: string;
        } | null;
        party: {
            id: string;
            name: string;
            address: string | null;
            phone: string | null;
            gstin: string | null;
            stateCode: string | null;
            city: string | null;
        };
        supplierBill: {
            number: string;
            id: string;
            supplierInvoiceNo: string;
        } | null;
        createdBy: {
            fullName: string;
        };
        approvedBy: {
            fullName: string;
        } | null;
        number: string;
        id: string;
        organizationId: string;
        createdAt: Date;
        createdById: string;
        status: import("@/lib/enums").NoteStatus;
        projectId: string | null;
        version: number;
        reason: string;
        partyId: string;
        taxMode: import("@/lib/enums").TaxMode;
        approvedById: string | null;
        approvedAt: Date | null;
        noteType: import("@/lib/enums").NoteType;
        partyRole: import("@/lib/enums").PartyRole;
        supplierBillId: string | null;
        clientInvoiceId: string | null;
        raBillId: string | null;
        financialYear: string | null;
        noteDate: Date;
        partyNoteRef: string | null;
    };
    can: {
        approve: boolean;
        approveBlockedReason: string | null;
        cancel: boolean;
    };
}>;
  noteAccess(actor: Actor, id: string): Promise<EntityAccess | null>;
  noteTargets(actor: Actor, projectId?: string | null): Promise<{
    bills: {
        id: string;
        label: string;
        project: string | null;
        outstanding: string;
        taxMode: import("@/lib/enums").TaxMode;
    }[];
}>;
}
