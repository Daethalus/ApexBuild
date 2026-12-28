import {
  BookOpenIcon,
  HouseIcon,
  InboxIcon,
  ListTodoIcon,
  ServerIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { AppShell } from "@/components/app-shell";
import { useUnreadInbox } from "@/components/inbox/inbox-provider";
import { WorkspaceSwitcher } from "@/components/workspaces/workspace-switcher";
import { useWorkspaces } from "@/components/workspaces/workspaces-provider";
import { WorkspaceTitle } from "@/lib/page-title";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

import { SidebarNav } from "./sidebar-nav";

/** The shell of the pages about one workspace, the one the URL names. */
export function WorkspaceShell({ children }: { children: ReactNode }) {
  const slug = useWorkspaceSlug();
  const { workspace } = useWorkspaces();
  const unread = useUnreadInbox();
  const href = (path: string) => workspaceHref(slug, path);
  return (
    <AppShell
      header={<WorkspaceSwitcher />}
      nav={
        <SidebarNav
          items={[
            { href: "/", label: "Account home", icon: HouseIcon },
            {
              href: href("/inbox"),
              label: "Inbox",
              icon: InboxIcon,
              count: workspace ? unread[workspace.id] : 0,
            },
            { href: href("/tasks"), label: "Tasks", icon: ListTodoIcon },
            { href: href("/workflows"), label: "Workflows", icon: WorkflowIcon },
            { href: href("/knowledge"), label: "Knowledge", icon: BookOpenIcon },
            { href: href("/agents"), label: "Agents", icon: ServerIcon },
          ]}
          label="Main"
        />
      }
    >
      <WorkspaceTitle name={workspace?.name ?? null}>{children}</WorkspaceTitle>
    </AppShell>
  );
}
