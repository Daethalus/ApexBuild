import { SettingsShell } from "@/components/settings/settings-shell";
import { redirect } from "@/lib/navigation";
import { requireUser } from "@/router/data";
import { KeepAliveOutlet } from "@/router/keep-alive";

/**
 * The account's personal settings. They are the same whichever workspace the
 * visitor is in, so like the server's their URL names none.
 */
export function PersonalSettingsLayout() {
  return (
    <SettingsShell area="personal" back="/">
      <KeepAliveOutlet depth={1} />
    </SettingsShell>
  );
}

/** Server settings are for server admins; everyone else lands on their account settings. */
export async function serverSettingsLoader(): Promise<null> {
  const user = await requireUser();
  if (!user.serverAdmin) redirect("/settings/account");
  return null;
}

export function ServerSettingsLayout() {
  return (
    <SettingsShell area="server" back="/">
      <KeepAliveOutlet depth={1} />
    </SettingsShell>
  );
}

/** The workspace's own settings. Its nav lists only the workspace's sections. */
export function WorkspaceSettingsLayout() {
  return (
    <SettingsShell area="workspace">
      <KeepAliveOutlet depth={2} />
    </SettingsShell>
  );
}
