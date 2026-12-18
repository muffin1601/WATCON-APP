import { redirect } from "next/navigation";
import { SHOW_TASKS } from "@/lib/features";

/** Tasks are temporarily switched off (see `@/lib/features`): every /tasks page sends the user to the dashboard. */
export default function TasksLayout({ children }: { children: React.ReactNode }) {
  if (!SHOW_TASKS) redirect("/dashboard");
  return children;
}
