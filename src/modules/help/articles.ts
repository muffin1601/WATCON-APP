import content from "./content.json";
import { SHOW_DEPARTMENTS, SHOW_TASKS } from "@/lib/features";
import { can, type Actor, type PermissionKey } from "@/lib/permissions/definitions";

export type HelpArticle = {
  id: string; title: string; category: string; summary: string;
  sections: { title: string; paragraphs: string[] }[];
  permission: string | null; route: string | null;
};
export const HELP_ARTICLES: HelpArticle[] = content;
export function helpForActor(actor: Actor): HelpArticle[] {
  return HELP_ARTICLES.filter((a) => (a.id === "notes" ? can(actor, "bills.view") : !a.permission || can(actor, a.permission as PermissionKey)) &&
    (a.id !== "administration" || actor.role === "SUPER_ADMIN") &&
    // Switched-off features (see `@/lib/features`) have no help topic.
    (a.id !== "departments" || SHOW_DEPARTMENTS) &&
    (a.id !== "tasks" || SHOW_TASKS) &&
    (!a.id.startsWith("role-") || actor.role === "SUPER_ADMIN" || a.id === `role-${actor.role.toLowerCase()}` || a.id === `role-${actor.role.toLowerCase()}-sales`));
}
