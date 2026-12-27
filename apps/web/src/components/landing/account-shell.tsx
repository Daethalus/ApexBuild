import {
  BookOpenIcon,
  LayoutDashboardIcon,
  LogOutIcon,
  MenuIcon,
  ServerCogIcon,
  SparklesIcon,
  UserIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { usePathname } from "@/lib/navigation";
import { useEffect, useState, type ReactNode } from "react";

import { useCurrentUser } from "@/components/auth/current-user-provider";
import { serverSettingsHref } from "@/components/settings/settings-sections";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useAppMode } from "@/lib/app-mode";
import { cn } from "@/lib/utils";
import type { PlatformOverview } from "@apex/protocol/director";

import { initials, roleLabel } from "./format";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
};

const navItems: NavItem[] = [
  { href: "/", label: "Overview", icon: LayoutDashboardIcon },
  { href: "/director", label: "Director", icon: SparklesIcon },
  { href: "/knowledge", label: "Knowledge", icon: BookOpenIcon },
];

/**
 * The account pages' chrome (docs/directors.md §7): a sidebar with the
 * account's sections and workspaces, a header, and a scrolling main column.
 * It is the account-level counterpart of `AppShell`, which needs a workspace
 * in the URL; this one names none. The overview (`/`), the director sessions
 * list (`/director`) and the knowledge directory (`/knowledge`) sit in it.
 */
export function AccountShell({
  overview,
  title,
  error,
  actions,
  sidebar,
  children,
}: {
  /** The sidebar's workspaces and their unread counts. */
  overview: PlatformOverview;
  title: string;
  /** A short error shown next to the title. */
  error?: string | null;
  /** Right-aligned header actions. */
  actions?: ReactNode;
  sidebar?: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-background">
      {open && (
        <div
          aria-hidden
          className="fixed inset-0 z-40 bg-black/40 md:hidden"
          onClick={() => setOpen(false)}
        />
      )}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground transition-transform md:static md:translate-x-0",
          open ? "translate-x-0" : "-translate-x-full"
        )}
      >
        <div className="flex h-14 shrink-0 items-center gap-1 border-b px-2.5">
          <Link
            className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring"
            href="/"
            onClick={() => setOpen(false)}
          >
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <SparklesIcon className="size-4" />
            </span>
            <span className="truncate font-semibold text-sm">ApexBuild</span>
          </Link>
          <Button
            aria-label="Close sidebar"
            className="ml-auto md:hidden"
            onClick={() => setOpen(false)}
            size="icon-sm"
            variant="ghost"
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <nav aria-label="Account" className="space-y-0.5 p-3">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isCurrent =
              item.href === "/"
                ? pathname === "/"
                : pathname === item.href || pathname.startsWith(`${item.href}/`);
            const className = cn(
              "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
              isCurrent
                ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                : "text-sidebar-foreground/80"
            );
            return (
              <Link
                aria-current={isCurrent ? "page" : undefined}
                className={className}
                href={item.href}
                key={item.href}
                onClick={() => setOpen(false)}
              >
                <Icon className="size-4 shrink-0" />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto border-t p-3">
          <p className="flex items-center justify-between px-2 pb-1 font-medium text-muted-foreground text-xs">
            Workspaces
            <span className="tabular-nums">{overview.workspaces.length}</span>
          </p>
          <ul className="space-y-0.5">
            {overview.workspaces.map((workspace) => (
              <li key={workspace.id}>
                <Link
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  href={`/${encodeURIComponent(workspace.slug)}/sessions`}
                  onClick={() => setOpen(false)}
                  title={`${workspace.name} — ${roleLabel(workspace.role)}`}
                >
                  <span className="flex size-5 shrink-0 items-center justify-center rounded bg-muted font-medium text-[9px]">
                    {initials(workspace.name)}
                  </span>
                  <span className="truncate">{workspace.name}</span>
                  {workspace.unreadInbox > 0 && (
                    <span className="ml-auto rounded-full bg-primary px-1.5 py-0.5 font-medium text-[10px] text-primary-foreground tabular-nums leading-none">
                      {workspace.unreadInbox}
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
          {sidebar}
        </div>

        <div className="border-t p-2">
          <AccountUserMenu />
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
          <Button
            aria-label="Open sidebar"
            className="md:hidden"
            onClick={() => setOpen(true)}
            size="icon-sm"
            variant="ghost"
          >
            <MenuIcon className="size-4" />
          </Button>
          <h1 className="truncate font-medium text-sm">{title}</h1>
          {error && <p className="truncate text-destructive text-xs">{error}</p>}
          {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </main>
    </div>
  );
}

function AccountUserMenu() {
  const { user, logout } = useCurrentUser();
  const mode = useAppMode();
  const [signingOut, setSigningOut] = useState(false);

  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await logout();
    } catch {
      setSigningOut(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${user.name || user.email}, account menu`}
        className="flex w-full min-w-0 items-center gap-2 rounded-md p-1 text-left hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-xs">
          {initials(user.name, user.email.split("@")[0])}
        </span>
        <span className="min-w-0">
          <span className="block truncate font-medium text-sm">{user.name || user.email}</span>
          <span className="block truncate text-muted-foreground text-xs">
            {user.name ? user.email : "Personal account"}
          </span>
        </span>
        {signingOut && <Spinner className="ml-auto size-4 shrink-0" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56" side="top" sideOffset={8}>
        <DropdownMenuItem className="py-2" render={<Link href="/settings/account" />}>
          <UserIcon />
          Account settings
        </DropdownMenuItem>
        <DropdownMenuItem className="py-2" render={<Link href="/settings/director" />}>
          <SparklesIcon />
          Director settings
        </DropdownMenuItem>
        {user.serverAdmin && (
          <DropdownMenuItem className="py-2" render={<Link href={serverSettingsHref(mode)} />}>
            <ServerCogIcon />
            Server settings
          </DropdownMenuItem>
        )}
        {/* The desktop app has one account, always signed in. */}
        {mode !== "local" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className={cn("py-2", signingOut && "opacity-50")}
              disabled={signingOut}
              onClick={() => void signOut()}
            >
              <LogOutIcon />
              Sign out
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
