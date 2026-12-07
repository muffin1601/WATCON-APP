import "server-only";
import { type Actor } from "@/lib/permissions/definitions";
import { departmentsById, memberVisible, projectsById, projectVisible, usersById, visibleTasks } from "@/lib/firebase/masters";
import { has } from "@/lib/firebase/store";
import type { SearchHit } from "./service.types";

/** Global header search on Firestore. */
export async function globalSearch(actor: Actor, raw: string): Promise<SearchHit[]> {
  const q = raw.trim().slice(0, 100);
  if (q.length < 2) return [];
  const org = actor.organizationId;
  const [projects, tasks, users, departments] = await Promise.all([projectsById(org), visibleTasks(actor), usersById(org), departmentsById(org)]);
  const projectHits = [...projects.values()].filter((p) => projectVisible(actor, p) && (has(p.name, q) || has(p.code, q) || has(p.siteAddress, q))).slice(0, 5);
  const taskHits = tasks.filter((t) => has(t.title, q) || has(t.code, q)).slice(0, 6);
  const memberHits = [...users.values()].filter((u) => memberVisible(actor, u) && (has(u.fullName, q) || has(u.employeeCode, q) || has(u.email, q))).slice(0, 5);
  const deptHits = [...departments.values()].filter((d) => has(d.name, q) || has(d.code, q)).slice(0, 4);
  return [
    ...projectHits.map((p) => ({ type: "project" as const, id: p.id, title: p.name, subtitle: `${p.code} · ${p.siteAddress}`, href: `/projects/${p.id}` })),
    ...taskHits.map((t) => ({ type: "task" as const, id: t.id, title: t.title, subtitle: `${t.code} · ${projects.get(t.projectId)?.name ?? ""}`, href: `/tasks/${t.id}` })),
    ...memberHits.map((m) => ({ type: "member" as const, id: m.id, title: m.fullName, subtitle: `${m.employeeCode}${m.designation ? ` · ${m.designation}` : ""}`, href: `/team-members/${m.id}` })),
    ...deptHits.map((d) => ({ type: "department" as const, id: d.id, title: d.name, subtitle: d.code, href: `/departments/${d.id}` })),
  ];
}
