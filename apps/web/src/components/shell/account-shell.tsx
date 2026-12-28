import { BookOpenIcon, LayoutDashboardIcon, ListTodoIcon } from "lucide-react";
import type { ReactNode } from "react";

import { AppShell } from "@/components/app-shell";
import { SidebarSessions } from "@/components/sessions/sidebar-sessions";
import { WorkspaceSwitcher } from "@/components/workspaces/workspace-switcher";
import { tasksHref } from "@/lib/workspaces/links";

import { SidebarNav, type SidebarNavItem } from "./sidebar-nav";

const navItems: SidebarNavItem[] = [
  { href: "/", label: "Overview", icon: LayoutDashboardIcon },
  { href: tasksHref, label: "Tasks", icon: ListTodoIcon },
  { href: "/knowledge", label: "Knowledge", icon: BookOpenIcon },
];

/** The shell of the account's own pages (docs/architecture.md §11.1). */
export function AccountShell({ children }: { children: ReactNode }) {
  return (
    <AppShell
      header={<WorkspaceSwitcher />}
      nav={<SidebarNav items={navItems} label="Account" />}
      sidebar={<SidebarSessions />}
    >
      {children}
    </AppShell>
  );
}
