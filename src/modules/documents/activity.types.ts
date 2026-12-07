// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of activity.
import type { Actor } from "@/lib/permissions/definitions";
export type ActivityItem = {
    id: string;
    at: string;
    actor: string;
    action: string;
    summary: string;
};

export interface Api {
  entityActivity(actor: Actor, entityType: string, entityId: string, take?: number): Promise<ActivityItem[]>;
  projectCommercialActivity(actor: Actor, projectId: string, take?: number): Promise<(ActivityItem & {
    entityType: string;
    entityId: string | null;
})[]>;
}
