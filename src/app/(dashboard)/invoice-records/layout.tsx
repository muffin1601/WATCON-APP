import { redirect } from "next/navigation";
import { SHOW_TALLY_RECORDS } from "@/lib/features";

/** Tally invoice records is temporarily switched off (see `@/lib/features`): every /invoice-records page sends the user to the dashboard. */
export default function InvoiceRecordsLayout({ children }: { children: React.ReactNode }) {
  if (!SHOW_TALLY_RECORDS) redirect("/dashboard");
  return children;
}
