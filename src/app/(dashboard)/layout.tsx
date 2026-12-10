import { AppShell } from "@/components/layout/app-shell";
import { requireUser } from "@/lib/auth/session";
import { getShellData } from "@/modules/settings/shell";
import { NAV_PERMISSIONS } from "@/components/layout/nav-permissions";
import { ROLE_LABELS, can } from "@/lib/permissions/definitions";
import { QUICK_ACTIONS } from "@/components/layout/quick-actions";

export default async function DashboardLayout({ children }: LayoutProps<"/">) {
  const user = await requireUser();
  const { orgName, unread } = await getShellData(user.organizationId, user.id);
  return (
    <AppShell
      user={{ id: user.id, fullName: user.fullName, email: user.email, roleLabel: ROLE_LABELS[user.role], employeeCode: user.employeeCode }}
      nav={{ id: user.id, canViewMembers: can(user, "members.view"), perms: NAV_PERMISSIONS.filter((p) => can(user, p)), tallyRecords: true }}
      orgName={orgName ?? "Watcon"}
      unread={unread}
      quick={QUICK_ACTIONS.filter((a) => can(user, a.perm)).map((a) => a.key)}
    >
      {children}
    </AppShell>
  );
}
