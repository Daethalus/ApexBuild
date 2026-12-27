import { Outlet } from "react-router";

import { CurrentUserProvider } from "@/components/auth/current-user-provider";
import { SettingsShell } from "@/components/settings/settings-shell";
import { WorkspacesProvider } from "@/components/workspaces/workspaces-provider";
import type { AuthUser } from "@/lib/auth/types";
import { redirect } from "@/lib/navigation";
import { requireUser } from "@/router/data";
import { KeepAliveOutlet } from "@/router/keep-alive";
import { useRouteData } from "@/router/route-data";

export const settingsLoader = () => requireUser();

/**
 * Account and server settings are the same whichever workspace the visitor is
 * in, so the URL names no workspace. Each area brings its own chrome.
 */
export function SettingsLayout() {
  const user = useRouteData<AuthUser>();
  return (
    <CurrentUserProvider initialUser={user}>
      <WorkspacesProvider>
        <Outlet />
      </WorkspacesProvider>
    </CurrentUserProvider>
  );
}

/** The account's personal settings. */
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
