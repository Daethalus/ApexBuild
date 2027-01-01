import {
  ArchiveIcon,
  ChevronRightIcon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import Link from "@/lib/link";
import { usePathname, useRouter } from "@/lib/navigation";
import { useEffect, useRef, useState } from "react";

import { AutonomyIcon } from "@/components/director/autonomy-menu";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { groupRecent, isFiltered, useRecentView } from "@/lib/sessions/recent-view";
import { usePreference } from "@/lib/use-preference";
import { cn } from "@/lib/utils";
import { allSessionsHref, sessionHref, sessionsHref } from "@/lib/workspaces/links";
import type { AccountSession } from "@apex/protocol/sessions";

import { RecentMenu } from "./recent-menu";
import { SessionOrigin } from "./session-origin";
import { sessionState } from "./session-state";
import { sidebarSessions, useSessions } from "./sessions-provider";

/** How often the list re-reads itself while the window is visible. */
const SESSIONS_POLL_MS = 30_000;

/** This browser's choice to fold the "Recent" group; "open" until it is changed. */
const RECENT_VIEW_KEY = "apex.sidebar.recent";

/** The link of the page being shown, in the look of `SidebarNav`. */
const CURRENT = "bg-sidebar-accent font-medium text-sidebar-accent-foreground";

/**
 * The sidebar's session list: the user's of every workspace, and the director's.
 * It stays while the user moves between the account's pages. "New session" stays
 * above it while it scrolls, except in a window too low for both.
 */
export function SidebarSessions() {
  const pathname = usePathname();
  const router = useRouter();
  const { sessions, outdated, error, archiveSession, pinSession, deleteSession, refresh } =
    useSessions();
  const { view, clearFilters } = useRecentView();
  /** The session whose pin, archive or delete request is in flight. */
  const [busy, setBusy] = useState<string | null>(null);
  /** The session the user asked to delete for good; the dialog confirms it. */
  const [confirmDelete, setConfirmDelete] = useState<AccountSession | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** What the last archive or delete did, with a pointer to the archived list. */
  const [notice, setNotice] = useState<"archived" | "deleted" | null>(null);
  /** The next change of page is this list's own, away from the session it removed. */
  const leaving = useRef(false);
  const [recentView, setRecentView] = usePreference(RECENT_VIEW_KEY, "open", [
    "open",
    "closed",
  ] as const);
  const recentOpen = recentView === "open";

  // Re-read whenever another page or the window is shown, so the run states
  // behind the icons are current. A slow poll catches runs that end meanwhile
  // (their events only refresh the page that follows them).
  useEffect(() => {
    const read = () => {
      if (!document.hidden) void refresh();
    };
    read();
    const timer = setInterval(read, SESSIONS_POLL_MS);
    document.addEventListener("visibilitychange", read);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [pathname, refresh]);

  // What the last action did is said on the page it was done on, or left for.
  useEffect(() => {
    if (!leaving.current) {
      setNotice(null);
      setActionError(null);
    }
    leaving.current = false;
  }, [pathname]);

  const { pinned, recent } = sidebarSessions(sessions ?? [], view);
  const groups = groupRecent(recent, view);
  const filtered = isFiltered(view);
  /** There are none at all. With a filter nobody knows, and its menu has to stay. */
  const none = sessions?.length === 0 && !filtered && !outdated;

  /** The session left this list: leave its page too if it is the one shown. */
  const leaveIfOpen = (id: string) => {
    // Not `pathname`: the user may have moved on while the request ran.
    if (window.location.pathname !== sessionHref(id)) return;
    leaving.current = true;
    router.push(sessionsHref);
  };

  const pin = async (id: string, pinnedValue: boolean) => {
    setBusy(id);
    setActionError(null);
    setNotice(null);
    try {
      await pinSession(id, pinnedValue);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Couldn't update the pin.");
    } finally {
      setBusy(null);
    }
  };

  const archive = async (id: string) => {
    setBusy(id);
    setActionError(null);
    setNotice(null);
    try {
      await archiveSession(id);
      setNotice("archived");
      leaveIfOpen(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Couldn't archive the session.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!confirmDelete) return;
    const id = confirmDelete.id;
    setBusy(id);
    setActionError(null);
    setNotice(null);
    try {
      await deleteSession(id);
      setConfirmDelete(null);
      setNotice("deleted");
      leaveIfOpen(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Couldn't delete the session.");
    } finally {
      setBusy(null);
    }
  };

  const row = (chat: AccountSession) => (
    <SessionRow
      active={pathname === sessionHref(chat.id)}
      busy={busy === chat.id}
      chat={chat}
      key={chat.id}
      onArchive={() => void archive(chat.id)}
      onDelete={() => setConfirmDelete(chat)}
      onPin={() => void pin(chat.id, !chat.pinnedAt)}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col [@media(max-height:32rem)]:block [@media(max-height:32rem)]:overflow-y-auto">
      <div className="shrink-0 p-3">
        <Link
          aria-current={pathname === sessionsHref ? "page" : undefined}
          className={cn(
            buttonVariants({ variant: "outline" }),
            "w-full justify-start",
            pathname === sessionsHref && cn(CURRENT, "dark:bg-sidebar-accent")
          )}
          href={sessionsHref}
        >
          <PlusIcon className="size-4" />
          New session
        </Link>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 pt-1 pb-3 [@media(max-height:32rem)]:overflow-visible">
        {error && <p className="px-2 text-destructive text-xs">{error}</p>}
        {actionError && <p className="px-2 text-destructive text-xs">{actionError}</p>}
        {notice && (
          <p className="px-2 text-muted-foreground text-xs">
            {notice === "archived" ? "Session archived." : "Session deleted permanently."}{" "}
            {notice === "archived" && (
              <Link
                className="underline underline-offset-2 hover:text-foreground"
                href={"/settings/archived-sessions"}
              >
                View archived
              </Link>
            )}
          </p>
        )}
        {!sessions && !error && (
          <p className="px-2 text-muted-foreground text-xs">Loading sessions…</p>
        )}
        {none && (
          <p className="px-2 text-muted-foreground text-xs">No sessions yet.</p>
        )}

        {pinned.length > 0 && (
          <div>
            <p className="flex items-center gap-1 px-2 pb-1 font-medium text-muted-foreground text-xs">
              <PinIcon className="size-3 shrink-0" />
              Pinned
            </p>
            <ul className="space-y-0.5">{pinned.map(row)}</ul>
          </div>
        )}

        {sessions && !none && (
          <div className="space-y-1">
            <Collapsible
              onOpenChange={(open) => setRecentView(open ? "open" : "closed")}
              open={recentOpen}
            >
              <div className="flex items-center gap-1 pr-1 pb-1">
                <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-1 font-medium text-muted-foreground text-xs transition-colors hover:text-foreground">
                  <ChevronRightIcon
                    className={cn("size-3 shrink-0 transition-transform", recentOpen && "rotate-90")}
                  />
                  Recent
                </CollapsibleTrigger>
                <RecentMenu />
              </div>
              <CollapsibleContent>
                {recent.length === 0 ? (
                  outdated ? (
                    !error && (
                      <p className="px-2 py-1 text-muted-foreground text-xs">Loading sessions…</p>
                    )
                  ) : filtered ? (
                    <p className="px-2 py-1 text-muted-foreground text-xs">
                      No sessions match the filters.{" "}
                      <button
                        className="underline underline-offset-2 hover:text-foreground"
                        onClick={clearFilters}
                        type="button"
                      >
                        Clear filters
                      </button>
                    </p>
                  ) : (
                    <p className="px-2 py-1 text-muted-foreground text-xs">No recent sessions.</p>
                  )
                ) : groups ? (
                  <div className="space-y-3">
                    {groups.map(({ id, label, sessions: grouped }) => (
                      <div key={id}>
                        <p className="truncate px-2 pb-1 text-muted-foreground text-xs" title={label}>
                          {label}
                        </p>
                        <ul aria-label={label} className="space-y-0.5">
                          {grouped.map(row)}
                        </ul>
                      </div>
                    ))}
                  </div>
                ) : (
                  <ul className="space-y-0.5">{recent.map(row)}</ul>
                )}
              </CollapsibleContent>
            </Collapsible>
            <Link
              aria-current={pathname === allSessionsHref ? "page" : undefined}
              className={cn(
                buttonVariants({ variant: "ghost", size: "sm" }),
                "w-full justify-center text-muted-foreground",
                pathname === allSessionsHref && CURRENT
              )}
              href={allSessionsHref}
            >
              View all
            </Link>
          </div>
        )}
      </div>

      <Dialog
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        open={confirmDelete !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this session permanently?</DialogTitle>
            <DialogDescription>
              “{confirmDelete?.title}” and its messages, files and runs are deleted for
              good. This can&apos;t be undone; archive it instead to keep it.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button
              disabled={busy === confirmDelete?.id}
              onClick={() => void remove()}
              variant="destructive"
            >
              {busy === confirmDelete?.id && <Spinner className="size-3.5" />}
              Delete permanently
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** One sidebar row: the session's state and title, and its pin/archive/delete menu. */
function SessionRow({
  chat,
  active,
  busy,
  onPin,
  onArchive,
  onDelete,
}: {
  chat: AccountSession;
  active: boolean;
  busy: boolean;
  onPin: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const state = sessionState(chat);
  return (
    <li className="group/item relative">
      <Link
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
          active && CURRENT
        )}
        href={sessionHref(chat.id)}
        title={`${chat.title} — ${chat.workspace?.name ?? "Director"}`}
      >
        {state.icon}
        <span className="min-w-0 flex-1 truncate">{chat.title}</span>
        {chat.autonomy === "automatic" && chat.kind === "director" && (
          <AutonomyIcon value={chat.autonomy} />
        )}
        {/* The menu's button takes its place. */}
        <span
          className={cn(
            "flex shrink-0 group-hover/item:opacity-0 group-has-[button:focus-visible]/item:opacity-0 group-has-data-popup-open/item:opacity-0",
            busy && "opacity-0"
          )}
        >
          <SessionOrigin session={chat} />
        </span>
        {state.label && <span className="sr-only">{state.label}</span>}
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`Options for session "${chat.title}"`}
          className={cn(
            buttonVariants({ variant: "ghost", size: "icon-xs" }),
            "-translate-y-1/2 absolute top-1/2 right-1 opacity-0 focus-visible:opacity-100 data-popup-open:opacity-100 group-hover/item:opacity-100",
            busy && "opacity-100"
          )}
          disabled={busy}
        >
          {busy ? (
            <Spinner className="size-3.5" />
          ) : (
            <MoreHorizontalIcon className="size-3.5" />
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onClick={onPin}>
            {chat.pinnedAt ? <PinOffIcon /> : <PinIcon />}
            {chat.pinnedAt ? "Unpin" : "Pin to top"}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onArchive}>
            <ArchiveIcon />
            Archive
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onDelete} variant="destructive">
            <Trash2Icon />
            Delete permanently
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}
