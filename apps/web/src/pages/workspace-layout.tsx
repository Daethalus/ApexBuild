import type { LoaderFunctionArgs } from "react-router";

import { AppShell } from "@/components/app-shell";
import type { AuthUser } from "@/lib/auth/types";
import { requireUser, workspaceAccess } from "@/router/data";
import { KeepAliveOutlet } from "@/router/keep-alive";
import { useRouteData } from "@/router/route-data";

/** The user, once they are known to be a member of the workspace in the URL. */
export async function workspaceLoader({ params }: LoaderFunctionArgs): Promise<AuthUser> {
  const [user] = await Promise.all([requireUser(), workspaceAccess(params.workspace!)]);
  return user;
}

export function WorkspaceLayout() {
  const user = useRouteData<AuthUser>();
  return (
    <AppShell user={user}>
      <KeepAliveOutlet depth={1} />
    </AppShell>
  );
}
