import { redirect } from "next/navigation";
import { SHOW_DEPARTMENTS } from "@/lib/features";

/** Departments are temporarily switched off (see `@/lib/features`): every /departments page sends the user to the dashboard. */
export default function DepartmentsLayout({ children }: { children: React.ReactNode }) {
  if (!SHOW_DEPARTMENTS) redirect("/dashboard");
  return children;
}
