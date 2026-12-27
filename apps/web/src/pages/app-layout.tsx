import { CurrentUserProvider } from "@/components/auth/current-user-provider";
import { InboxProvider } from "@/components/inbox/inbox-provider";
import { SessionsProvider } from "@/components/sessions/sessions-provider";
import { AccountShell } from "@/components/shell/account-shell";
import { WorkspacesProvider } from "@/components/workspaces/workspaces-provider";
import type { AuthUser } from "@/lib/auth/types";
import { requireUser } from "@/router/data";
import { KeepAliveOutlet } from "@/router/keep-alive";
import { useRouteData } from "@/router/route-data";

export const appLoader = () => requireUser();

/** The first segments of the account's pages. The others are settings and workspaces. */
const ACCOUNT_SEGMENTS = new Set(["", "sessions", "tasks", "knowledge"]);

/**
 * Everything behind sign-in. What the account's pages and the workspaces share
 * is loaded here once, and stays while you move between them.
 */
export function AppLayout() {
  const user = useRouteData<AuthUser>();
  return (
    <CurrentUserProvider initialUser={user}>
      <WorkspacesProvider>
        <SessionsProvider>
          <InboxProvider>
            <KeepAliveOutlet
              depth={0}
              group={(segment) => (ACCOUNT_SEGMENTS.has(segment) ? "" : segment)}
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
      <KeepAliveOutlet depth={0} />
    </AccountShell>
  );
}
