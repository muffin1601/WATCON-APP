// Generated from the former PostgreSQL implementation's signatures. Public contract (types only) of service.
import { type Actor } from "@/lib/permissions/definitions";
export type SearchHit = {
    type: "project" | "task" | "member" | "department";
    id: string;
    title: string;
    subtitle: string;
    href: string;
};

export interface Api {
  globalSearch(actor: Actor, raw: string): Promise<SearchHit[]>;
}
