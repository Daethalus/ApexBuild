import { LogOutIcon, MonitorIcon, ServerCogIcon, SettingsIcon, SparklesIcon, UserIcon } from "lucide-react";
import Link from "@/lib/link";
import { useState } from "react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { useAppMode } from "@/lib/app-mode";
import { isWorkspaceAdmin } from "@/lib/workspaces/types";
import { cn } from "@/lib/utils";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

import { initials } from "../landing/format";
import { serverSettingsHref, settingsHref } from "../settings/settings-sections";
import { ServerChoiceItems } from "../desktop/server-choice";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import { useCurrentUser } from "./current-user-provider";

export function UserMenu() {
  const workspace = useWorkspaceSlug();
  const { user, logout } = useCurrentUser();
  const { role } = useWorkspaces();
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
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md p-1 text-left hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring"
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
        <DropdownMenuItem
          className="py-2"
          render={<Link href="/settings/account" />}
        >
          <UserIcon />
          Account settings
        </DropdownMenuItem>
        {/* The account's director, for every workspace (docs/directors.md). */}
        <DropdownMenuItem className="py-2" render={<Link href="/settings/director" />}>
          <SparklesIcon />
          Director settings
        </DropdownMenuItem>
        {workspace && role && isWorkspaceAdmin(role) && (
          <DropdownMenuItem
            className="py-2"
            render={<Link href={`/${encodeURIComponent(workspace)}/settings/general`} />}
          >
            <SettingsIcon />
            Workspace settings
          </DropdownMenuItem>
        )}
        {/* How agents run on it: the desktop app's one worker. */}
        {mode === "local" && (
          <DropdownMenuItem className="py-2" render={<Link href={settingsHref("", "workers")} />}>
            <MonitorIcon />
            Computer settings
          </DropdownMenuItem>
        )}
        {/* The server's settings (accounts, GitHub App): server admins only. */}
        {user.serverAdmin && (
          <DropdownMenuItem className="py-2" render={<Link href={serverSettingsHref(mode)} />}>
            <ServerCogIcon />
            Server settings
          </DropdownMenuItem>
        )}
        <ServerChoiceItems />
        {/* The desktop app has one account, always signed in at the computer itself. */}
        {(mode !== "local" || user.viaDevice) && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className={cn("py-2", signingOut && "opacity-50")}
              disabled={signingOut}
              onClick={() => void signOut()}
            >
              <LogOutIcon />
              {user.viaDevice ? "Unpair this device" : "Sign out"}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
