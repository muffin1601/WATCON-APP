import { redirect } from "next/navigation";
import { SHOW_NOTES } from "@/lib/features";

/** Credit / debit notes is temporarily switched off (see `@/lib/features`): every /notes page sends the user to the dashboard. */
export default function NotesLayout({ children }: { children: React.ReactNode }) {
  if (!SHOW_NOTES) redirect("/dashboard");
  return children;
}
