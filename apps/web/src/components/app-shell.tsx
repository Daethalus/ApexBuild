import {
  BookOpenIcon,
  BotIcon,
  InboxIcon,
  ListTodoIcon,
  ServerIcon,
  WorkflowIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { usePathname } from "@/lib/navigation";
import {
  createContext,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { request } from "@/lib/api-client";
import type { AuthUser } from "@/lib/auth/types";
import { cn } from "@/lib/utils";
import { workspaceApi, workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import { CurrentUserProvider } from "./auth/current-user-provider";
import { UserMenu } from "./auth/user-menu";
import { InboxNotifier } from "./inbox/inbox-notifier";
import { SessionListGate } from "./sessions/sidebar-sessions";
import { SessionsProvider } from "./sessions/sessions-provider";
import { ModelUsage } from "./usage/model-usage";
import { WorkspaceSwitcher } from "./workspaces/workspace-switcher";
import { WorkspacesProvider } from "./workspaces/workspaces-provider";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
};

/** Section paths; the URL's workspace slug is prefixed when they are rendered. */
const navItems: NavItem[] = [
  { href: "/inbox", label: "Inbox", icon: InboxIcon },
  { href: "/sessions", label: "Sessions", icon: BotIcon },
  { href: "/tasks", label: "Tasks", icon: ListTodoIcon },
  { href: "/workflows", label: "Workflows", icon: WorkflowIcon },
  { href: "/knowledge", label: "Knowledge", icon: BookOpenIcon },
  { href: "/agents", label: "Agents", icon: ServerIcon },
];

const SidebarContext = createContext<{ openSidebar: () => void; hasSidebar: boolean }>({
  openSidebar: () => {},
  hasSidebar: false,
});

/** Lets page headers open the mobile sidebar drawer. */
export const useAppSidebar = () => useContext(SidebarContext);

export function AppShell({ user, children }: { user: AuthUser; children: ReactNode }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <CurrentUserProvider initialUser={user}>
      <WorkspacesProvider>
        <SessionsProvider>
          <SidebarContext.Provider value={{ openSidebar: () => setOpen(true), hasSidebar: true }}>
            <div className="flex h-dvh w-full overflow-hidden bg-background">
              {/* URL reads live behind Suspense so the App Shell stays URL-independent. */}
              <Suspense fallback={null}>
                <CloseOnNavigate onNavigate={() => setOpen(false)} />
              </Suspense>
              <AppSidebar onClose={() => setOpen(false)} open={open} />
              <InboxNotifier />
              {children}
            </div>
          </SidebarContext.Provider>
        </SessionsProvider>
      </WorkspacesProvider>
    </CurrentUserProvider>
  );
}

/** Closes the mobile drawer whenever the route changes. */
function CloseOnNavigate({ onNavigate }: { onNavigate: () => void }) {
  const pathname = usePathname();
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (pathname !== lastPath.current) {
      lastPath.current = pathname;
      onNavigate();
    }
  }, [pathname, onNavigate]);
  return null;
}

function AppSidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const workspace = useWorkspaceSlug();
  const inboxUnread = useInboxUnread(workspace);
  return (
    <>
      {open && (
        <div
          aria-hidden
          className="fixed inset-0 z-40 bg-black/40 md:hidden"
          onClick={onClose}
        />
      )}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground transition-transform md:static md:translate-x-0",
          open ? "translate-x-0" : "-translate-x-full"
        )}
      >
        <div className="flex h-14 shrink-0 items-center gap-1 border-b px-2.5">
          <WorkspaceSwitcher />
          <Button
            aria-label="Close sidebar"
            className="ml-auto md:hidden"
            onClick={onClose}
            size="icon-sm"
            variant="ghost"
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <Suspense
          fallback={<NavLinks inboxUnread={0} pathname={null} workspace={workspace} />}
        >
          <ActiveNavLinks inboxUnread={inboxUnread} workspace={workspace} />
        </Suspense>

        <div className="min-h-0 flex-1 overflow-y-auto border-t">
          <Suspense fallback={null}>
            <SessionListGate />
          </Suspense>
        </div>

        <div className="border-t p-2">
          <ModelUsage />
          <div className="flex items-center gap-2">
            <UserMenu />
          </div>
        </div>
      </aside>
    </>
  );
}

/** Re-read the inbox badge when the inbox page changes something. */
function useInboxUnread(workspace: string) {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      request<{ unread: number }>(workspaceApi(workspace, "/inbox"))
        .then((data) => { if (!cancelled) setUnread(data.unread); })
        .catch(() => {});
    };
    load();
    window.addEventListener("apex-inbox-change", load);
    return () => {
      cancelled = true;
      window.removeEventListener("apex-inbox-change", load);
    };
  }, [workspace]);
  return unread;
}

function ActiveNavLinks({ inboxUnread, workspace }: { inboxUnread: number; workspace: string }) {
  return <NavLinks inboxUnread={inboxUnread} pathname={usePathname()} workspace={workspace} />;
}

function NavLinks({
  pathname,
  inboxUnread,
  workspace,
}: {
  pathname: string | null;
  inboxUnread: number;
  workspace: string;
}) {
  return (
    <nav aria-label="Main" className="space-y-0.5 p-3">
      {navItems.map((item) => {
        const href = workspaceHref(workspace, item.href);
        const active = pathname !== null && (pathname === href || pathname.startsWith(`${href}/`));
        const Icon = item.icon;
        const badge = item.href === "/inbox" ? inboxUnread : 0;
        return (
          <Link
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
              active
                ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                : "text-sidebar-foreground/80"
            )}
            href={href}
            key={item.href}
          >
            <Icon className="size-4 shrink-0" />
            {item.label}
            {badge > 0 ? (
              <span className="ml-auto rounded-full bg-primary px-1.5 py-0.5 font-medium text-[10px] text-primary-foreground tabular-nums leading-none">
                {badge}
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}

