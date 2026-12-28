import { CurrentUserProvider } from "@/components/auth/current-user-provider";
import { InboxProvider } from "@/components/inbox/inbox-provider";
import { SessionsProvider } from "@/components/sessions/sessions-provider";
import { AccountShell } from "@/components/shell/account-shell";
import { WorkspacesProvider } from "@/components/workspaces/workspaces-provider";
import { request } from "@/lib/api-client";
import type { AuthUser } from "@/lib/auth/types";
import type { WorkspaceMembership, WorkspacesResponse } from "@/lib/workspaces/types";
import { requireUser } from "@/router/data";
import { KeepAliveOutlet } from "@/router/keep-alive";
import { useRouteData } from "@/router/route-data";

type AppData = {
  user: AuthUser;
  /** `null` when they couldn't be loaded: their provider then tries again and says so. */
  workspaces: WorkspaceMembership[] | null;
};

/** The workspaces too: a message can be sent as soon as the page shows, to the chosen one. */
export async function appLoader(): Promise<AppData> {
  const user = await requireUser();
  const workspaces = await request<WorkspacesResponse>("/api/workspaces").then(
    (result) => result.workspaces,
    () => null
  );
  return { user, workspaces };
}

/** The first segments of the account's pages. The others are settings and workspaces. */
const ACCOUNT_SEGMENTS = new Set(["", "inbox", "sessions", "tasks", "knowledge"]);

/**
 * Everything behind sign-in. What the account's pages and the workspaces share
 * is loaded here once, and stays while you move between them.
 */
export function AppLayout() {
  const { user, workspaces } = useRouteData<AppData>();
  return (
    <CurrentUserProvider initialUser={user}>
      <WorkspacesProvider initialWorkspaces={workspaces}>
        <SessionsProvider>
          <InboxProvider>
            <KeepAliveOutlet
              depth={0}
              group={(segment) => (ACCOUNT_SEGMENTS.has(segment) ? "" : segment)}
              keep=""
            />
          </InboxProvider>
        </SessionsProvider>
      </WorkspacesProvider>
    </CurrentUserProvider>
  );
}

/** The account's pages: one sidebar, which stays while you move between them. */
export function AccountLayout() {
  return (
    <AccountShell>
      <KeepAliveOutlet depth={0} keep="sessions" />
    </AccountShell>
  );
}
