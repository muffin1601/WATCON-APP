// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of milestone-billing.
import { type Actor } from "@/lib/permissions/definitions";
import { type MilestoneInput } from "@/modules/commercial/payment-terms";
export type SoForBilling = {
  id: string;
  status: string;
  total: import("decimal.js").Decimal;
  lines: { itemBrandId: string | null; taxable: import("decimal.js").Decimal; quantity: import("decimal.js").Decimal; deliveredQty: import("decimal.js").Decimal; returnedQty: import("decimal.js").Decimal }[];
  milestones: { id: string; sortOrder: number; label: string; basis: string; percent: import("decimal.js").Decimal | null; amount: import("decimal.js").Decimal; trigger: string; dueDate: Date | null; days: number | null; note: string | null; achievedAt: Date | null }[];
};

export interface Api {
  getSoBilling(actor: Actor, soId: string): Promise<{
    can: {
        editSchedule: boolean;
        markAchieved: boolean;
    };
    contractValue: string;
    eligible: string;
    received: string;
    dueNow: string;
    remaining: string;
    milestones: {
        id: string;
        label: string;
        basis: string;
        percent: string | null;
        amount: string;
        trigger: string;
        triggerLabel: "Advance (with order)" | "On order confirmation" | "On approval of drawings" | "On delivery" | "On installation" | "On completion / handover" | "On a fixed date" | "Net days after invoice" | "Custom event";
        dueDate: string | null;
        days: number | null;
        note: string | null;
        achievedAt: string | null;
        eligible: string;
        eligibleReason: string;
        received: string;
        dueNow: string;
        state: string;
    }[];
}>;
  setSoMilestones(actor: Actor, soId: string, input: unknown): Promise<void>;
  markMilestoneAchieved(actor: Actor, milestoneId: string, note: string | null): Promise<void>;
}
