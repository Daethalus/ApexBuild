import { BookOpenIcon, InboxIcon, LayoutDashboardIcon, ListTodoIcon } from "lucide-react";
import type { ReactNode } from "react";

import { AppShell } from "@/components/app-shell";
import { useUnreadInbox } from "@/components/inbox/inbox-provider";
import { SidebarSessions } from "@/components/sessions/sidebar-sessions";
import { WorkspaceSwitcher } from "@/components/workspaces/workspace-switcher";
import { inboxHref, tasksHref } from "@/lib/workspaces/links";

import { SidebarNav } from "./sidebar-nav";

/** The shell of the account's own pages (docs/architecture.md §11.1). */
export function AccountShell({ children }: { children: ReactNode }) {
  const unread = useUnreadInbox();
  return (
    <AppShell
      header={<WorkspaceSwitcher />}
      nav={
        <SidebarNav
          items={[
            { href: "/", label: "Overview", icon: LayoutDashboardIcon },
            { href: inboxHref(), label: "Inbox", icon: InboxIcon, count: unread },
            { href: tasksHref, label: "Tasks", icon: ListTodoIcon },
            { href: "/knowledge", label: "Knowledge", icon: BookOpenIcon },
          ]}
          label="Account"
        />
      }
      sidebar={<SidebarSessions />}
    >
      {children}
    </AppShell>
  );
}
