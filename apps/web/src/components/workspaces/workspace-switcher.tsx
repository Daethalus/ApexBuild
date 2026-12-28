import { Building2Icon, CheckIcon, ChevronDownIcon, HouseIcon, PlusIcon, SettingsIcon, SparklesIcon } from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { useState } from "react";

import { useAppSidebar } from "@/components/app-shell";
import { useUnreadInbox } from "@/components/inbox/inbox-provider";
import { UnreadCount } from "@/components/shell/sidebar-nav";
import { Dialog } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAppMode } from "@/lib/app-mode";
import { workspaceGroups } from "@/lib/workspaces/groups";
import { sessionsHref, workspaceHome } from "@/lib/workspaces/links";
import { isWorkspaceAdmin } from "@/lib/workspaces/types";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import { selectWorkspace } from "@/lib/workspaces/workspace-choice";

import { CreateWorkspaceDialog } from "./create-workspace-dialog";
import { useWorkspaces } from "./workspaces-provider";

/**
 * The top of every sidebar: where the user is, and the menu that leads to
 * Account home and their workspaces, the only list of them in the app's frame.
 */
export function WorkspaceSwitcher() {
  const router = useRouter();
  const home = useWorkspaceSlug() === "";
  const unread = useUnreadInbox();
  const { closeSidebar } = useAppSidebar();
  const { workspace, workspaces, role, error, refresh } = useWorkspaces();
  const [creating, setCreating] = useState(false);
  const mode = useAppMode();
  /** Inside a workspace its Inbox link has the count that matters there. */
  const totalUnread = home ? Object.values(unread).reduce((sum, count) => sum + count, 0) : 0;
  const name = home ? "ApexBuild" : workspace?.name;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={name ? `${name}, ${totalUnread ? `${totalUnread} unread, ` : ""}switch workspace` : "Select workspace"}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md p-1.5 text-left hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <SparklesIcon className="size-4" />
          </span>
          <span className="truncate text-sm font-semibold">{name ?? (error ? "Workspaces unavailable" : "Loading workspaces…")}</span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            <UnreadCount count={totalUnread} />
            <ChevronDownIcon className="size-4 text-muted-foreground" />
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-64" sideOffset={8}>
          {workspaces?.length ? workspaceGroups(workspaces, mode).map((group) => (
            <DropdownMenuGroup key={group.id}>
              <DropdownMenuLabel className="truncate">{group.name}</DropdownMenuLabel>
              {group.workspaces.map((item) => (
                <DropdownMenuItem
                  className="gap-2 py-2"
                  key={item.id}
                  // The one the user is in leaves them on the page they are on.
                  {...(item.id === workspace?.id
                    ? { onClick: closeSidebar }
                    : { render: <Link href={workspaceHome(item.slug)} /> })}
                  title={item.name}
                >
                  <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded bg-muted text-xs font-medium">{item.name.slice(0, 2).toUpperCase()}</span>
                  <span className="truncate">{item.name}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-2">
                    <UnreadCount count={unread[item.id] ?? 0} />
                    {item.id === workspace?.id && <CheckIcon aria-label="Current workspace" className="size-4" />}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          )) : !error && (
            <DropdownMenuItem disabled>{workspaces ? "No workspace yet" : "Loading workspaces…"}</DropdownMenuItem>
          )}
          {error && (
            <DropdownMenuGroup>
              <DropdownMenuLabel className="text-destructive">{error}</DropdownMenuLabel>
              <DropdownMenuItem closeOnClick={false} onClick={() => void refresh()}>Retry loading workspaces</DropdownMenuItem>
            </DropdownMenuGroup>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem className="py-2" render={<Link href="/" />}>
            <HouseIcon />Account home
            {home && <CheckIcon aria-label="You are here" className="ml-auto size-4" />}
          </DropdownMenuItem>
          {role && isWorkspaceAdmin(role) && (
            <DropdownMenuItem className="py-2" disabled={!workspace} render={<Link href={`/${workspace?.slug}/settings/general`} />}>
              <SettingsIcon />Workspace settings
            </DropdownMenuItem>
          )}
          {mode !== "local" && (
            <DropdownMenuItem className="py-2" render={<Link href="/settings/organizations" />}>
              <Building2Icon />Organizations
            </DropdownMenuItem>
          )}
          <DropdownMenuItem className="py-2" disabled={!workspaces} onClick={() => setCreating(true)}>
            <PlusIcon />Create workspace
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={creating} onOpenChange={setCreating}>
        {creating && (
          <CreateWorkspaceDialog
            onClose={() => setCreating(false)}
            onCreated={(workspace) => {
              setCreating(false);
              closeSidebar();
              // It starts with its first session.
              selectWorkspace(workspace.slug);
              router.push(sessionsHref);
            }}
          />
        )}
      </Dialog>
    </>
  );
}
