import {
  BookOpenIcon,
  HouseIcon,
  ListTodoIcon,
  ServerIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { AppShell } from "@/components/app-shell";
import { useUnreadInbox } from "@/components/inbox/inbox-provider";
import { type WorkspaceSection, workspaceSections } from "@/components/settings/settings-sections";
import { WorkspaceSwitcher } from "@/components/workspaces/workspace-switcher";
import { useWorkspaces } from "@/components/workspaces/workspaces-provider";
import { useAppMode } from "@/lib/app-mode";
import { WorkspaceTitle } from "@/lib/page-title";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

import { SidebarNav } from "./sidebar-nav";

/** The shell of the pages about one workspace, the one the URL names. */
export function WorkspaceShell({ children }: { children: ReactNode }) {
  const slug = useWorkspaceSlug();
  const { workspace, role } = useWorkspaces();
  const sections = workspaceSections(role, useAppMode());
  const unread = useUnreadInbox();
  const href = (path: string) => workspaceHref(slug, path);
  // The settings the user may open are pages like the others: General leads, the rest follow the work.
  const item = ({ slug: section, label, icon }: WorkspaceSection) => ({ href: href(`/${section}`), label, icon });
  return (
    <AppShell
      header={<WorkspaceSwitcher />}
      nav={
        <SidebarNav
          items={[
            ...sections.filter((section) => section.slug === "general").map(item),
            { href: href("/tasks"), label: "Tasks", icon: ListTodoIcon },
            { href: href("/workflows"), label: "Workflows", icon: WorkflowIcon },
            { href: href("/agents"), label: "Agents", icon: ServerIcon },
            { href: href("/knowledge"), label: "Knowledge", icon: BookOpenIcon },
            ...sections.filter((section) => section.slug !== "general").map(item),
            // The way out. The inbox is there, for all workspaces.
            { href: "/", label: "Account home", icon: HouseIcon, count: unread },
          ]}
          label="Main"
        />
      }
    >
      <WorkspaceTitle name={workspace?.name ?? null}>{children}</WorkspaceTitle>
    </AppShell>
  );
}
