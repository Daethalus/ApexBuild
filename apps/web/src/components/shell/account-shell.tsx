import {
  BookOpenIcon,
  BotIcon,
  LayoutDashboardIcon,
  ListTodoIcon,
  SparklesIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { AppShell } from "@/components/app-shell";
import { useUnreadInbox } from "@/components/inbox/inbox-provider";
import { roleLabel } from "@/components/landing/format";
import { SidebarSessions } from "@/components/sessions/sidebar-sessions";
import { WorkspaceTile } from "@/components/workspaces/workspace-tile";
import { useWorkspaces } from "@/components/workspaces/workspaces-provider";
import Link from "@/lib/link";
import { usePathname } from "@/lib/navigation";
import { sessionsHref, tasksHref, workspaceHome } from "@/lib/workspaces/links";

import { SidebarNav, type SidebarNavItem, UnreadCount } from "./sidebar-nav";

const navItems: SidebarNavItem[] = [
  { href: "/", label: "Overview", icon: LayoutDashboardIcon },
  { href: sessionsHref, label: "Sessions", icon: BotIcon },
  { href: tasksHref, label: "Tasks", icon: ListTodoIcon },
  { href: "/knowledge", label: "Knowledge", icon: BookOpenIcon },
];

/** The shell of the account's own pages (docs/architecture.md §11.1). */
export function AccountShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const inSessions = pathname === sessionsHref || pathname.startsWith(`${sessionsHref}/`);
  return (
    <AppShell
      header={
        <Link
          className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring"
          href="/"
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <SparklesIcon className="size-4" />
          </span>
          <span className="truncate font-semibold text-sm">ApexBuild</span>
        </Link>
      }
      nav={<SidebarNav items={navItems} label="Account" />}
      sidebar={
        <>
          {inSessions && <SidebarSessions />}
          <SidebarWorkspaces />
        </>
      }
    >
      {children}
    </AppShell>
  );
}

/** The user's workspaces with their unread items. Each opens on its board. */
function SidebarWorkspaces() {
  const { workspaces, error } = useWorkspaces();
  const unread = useUnreadInbox();
  return (
    <div className="p-3">
      <p className="flex items-center justify-between px-2 pb-1 font-medium text-muted-foreground text-xs">
        Workspaces
        {workspaces && <span className="tabular-nums">{workspaces.length}</span>}
      </p>
      {!workspaces && error && <p className="px-2 text-destructive text-xs">{error}</p>}
      <ul className="space-y-0.5">
        {workspaces?.map((workspace) => (
          <li key={workspace.id}>
            <Link
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              href={workspaceHome(workspace.slug)}
              title={`${workspace.name} — ${roleLabel(workspace.role)}`}
            >
              <WorkspaceTile name={workspace.name} />
              <span className="truncate">{workspace.name}</span>
              <UnreadCount count={unread[workspace.id] ?? 0} />
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
