// Public contract (types only) of the global search service.
import { type Actor } from "@/lib/permissions/definitions";
export type SearchHitType = "project" | "task" | "member" | "department" | "document" | "party" | "item";
export type SearchHit = {
    type: SearchHitType;
    id: string;
    title: string;
    subtitle: string;
    href: string;
};

export interface Api {
  globalSearch(actor: Actor, raw: string): Promise<SearchHit[]>;
}
