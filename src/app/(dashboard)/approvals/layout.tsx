import { redirect } from "next/navigation";
import { SHOW_INBOX } from "@/lib/features";

/** The approvals inbox is temporarily switched off (see `@/lib/features`): every /approvals page sends the user to the dashboard. */
export default function ApprovalsLayout({ children }: { children: React.ReactNode }) {
  if (!SHOW_INBOX) redirect("/dashboard");
  return children;
}
