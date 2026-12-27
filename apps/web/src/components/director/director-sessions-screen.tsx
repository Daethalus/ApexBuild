// Shared account navigation for director drafts, conversations and bulk management.
import {
  ArchiveIcon,
  CircleDashedIcon,
  CircleXIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SettingsIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import Link from "@/lib/link";
import { useSelectedLayoutSegment } from "@/lib/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { AccountShell } from "@/components/landing/account-shell";
import { plural } from "@/components/landing/format";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import { ApiError, directorApi } from "@/lib/director/client";
import { cn } from "@/lib/utils";
import type {
  DirectorSessionSummary,
  OverviewResponse,
  PlatformOverview,
} from "@apex/protocol/director";

import { AutonomyIcon, autonomyLabel } from "./autonomy-menu";

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** How often the list re-reads its sessions (and the sidebar its counts). */
const REFRESH_MS = 15_000;

/**
 * Every director session, newest first, with checkboxes for deleting many at
 * once. A row opens its conversation at `/director/:id`.
 */
export function DirectorSessionsScreen({
  initialOverview,
  children,
}: {
  /** The sidebar's workspaces and inbox badge, loaded with the page. */
  initialOverview: PlatformOverview;
  children: ReactNode;
}) {
  const segment = useSelectedLayoutSegment();
  const all = segment === "all";
  const sessionId = all ? undefined : segment ?? undefined;
  const [overview, setOverview] = useState(initialOverview);
  /** `null` until the first read answers. */
  const [sessions, setSessions] = useState<DirectorSessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Ids the user ticked; an id that leaves the list is ignored, not acted on. */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /** How many sessions the last bulk delete removed. */
  const [deletedCount, setDeletedCount] = useState<number | null>(null);
  /** The delete dialog is up: the selected sessions go for good if confirmed. */
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** How many sessions the open delete dialog names, kept while it fades out. */
  const [pendingDelete, setPendingDelete] = useState(0);
  const selectAllRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      const [list, next] = await Promise.all([
        directorApi.sessions(true),
        // The sidebar's counts are cosmetic here: keep the last ones on failure.
        request<OverviewResponse>("/api/overview").catch(() => null),
      ]);
      setSessions(list.sessions);
      if (next) setOverview(next.overview);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load the director sessions.");
    }
  }, []);

  // Read the list when the screen opens, then poll: a director's reply can
  // finish (or fail) while the list is open, and the icons should say so.
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (!cancelled) void refresh();
    };
    // Deferred to a task so the first read doesn't set state in the effect body.
    const first = setTimeout(load, 0);
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [refresh]);

  // A draft gets its id on first send. Existing chats already have a sidebar row.
  const missingId = sessions && sessionId && !sessions.some((row) => row.id === sessionId)
    ? sessionId
    : null;
  useEffect(() => {
    if (!missingId) return;
    const timer = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(timer);
  }, [missingId, refresh]);

  const list = sessions;
  const selectedCount = list ? list.filter((s) => selected.has(s.id)).length : 0;
  const allSelected = (list?.length ?? 0) > 0 && selectedCount === (list?.length ?? 0);
  const someSelected = selectedCount > 0 && !allSelected;

  // The header checkbox shows a dash while only some sessions are ticked.
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleAll = () => {
    setDeletedCount(null);
    setSelected(allSelected ? new Set() : new Set(list?.map((s) => s.id) ?? []));
  };

  const update = async (session: DirectorSessionSummary, action: "pin" | "archive") => {
    setUpdating(true);
    setActionError(null);
    try {
      if (action === "archive") await directorApi.archiveSession(session.id, !session.archivedAt);
      else await directorApi.pinSession(session.id, !session.pinnedAt);
      await refresh();
    } catch {
      setActionError("Couldn't update the session.");
    } finally {
      setUpdating(false);
    }
  };

  const archiveButton = (session: DirectorSessionSummary, compact = false) => {
    const label = session.archivedAt ? "Restore" : "Archive";
    return (
      <Button
        aria-label={label + " " + session.title}
        title={label}
        disabled={updating || deleting}
        onClick={() => void update(session, "archive")}
        size={compact ? "icon-sm" : "sm"}
        variant="ghost"
      >
        {compact ? <ArchiveIcon className="size-3.5" /> : label}
      </Button>
    );
  };

  const group = (label: string, rows: DirectorSessionSummary[]) => (
    <section className="mt-4">
      <h2 className="px-2 pb-1 font-medium text-muted-foreground text-xs">{label}</h2>
      {rows.map((row) => {
        const Pin = row.pinnedAt ? PinOffIcon : PinIcon;
        return (
          <div key={row.id} className={cn("flex items-center rounded-md hover:bg-sidebar-accent", sessionId === row.id && "bg-sidebar-accent")}>
            <Link
              aria-current={sessionId === row.id ? "page" : undefined}
              className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-sm"
              href={`/director/${encodeURIComponent(row.id)}`}
              title={
                row.autonomy === "automatic"
                  ? `${row.title} — ${autonomyLabel(row.autonomy)}`
                  : row.title
              }
            >
              {directorSessionState(row).icon}
              <span className="truncate">{row.title}</span>
              {row.autonomy === "automatic" && <AutonomyIcon className="ml-auto" value={row.autonomy} />}
            </Link>
            <Button
              aria-label={`${row.pinnedAt ? "Unpin" : "Pin"} ${row.title}`}
              disabled={updating}
              onClick={() => void update(row, "pin")}
              size="icon-sm"
              variant="ghost"
            >
              <Pin className="size-3.5" />
            </Button>
            {archiveButton(row, true)}
          </div>
        );
      })}
      {!rows.length && <p className="px-2 text-muted-foreground text-xs">No sessions yet</p>}
    </section>
  );

  const pinned = list?.filter((row) => !row.archivedAt && row.pinnedAt)
    .sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "")) ?? [];

  /**
   * Delete the ticked sessions for good. The API deletes one session per call;
   * one that is already gone (404) counts as deleted.
   */
  const remove = async () => {
    const ids = (list ?? []).filter((s) => selected.has(s.id)).map((s) => s.id);
    if (ids.length === 0) return;
    setDeleting(true);
    setActionError(null);
    setDeletedCount(null);
    const results = await Promise.allSettled(ids.map((id) => directorApi.removeSession(id)));
    const removed = new Set(
      ids.filter((_, i) => {
        const result = results[i];
        return (
          result.status === "fulfilled" ||
          (result.reason instanceof ApiError && result.reason.status === 404)
        );
      })
    );
    setSessions((prev) => prev?.filter((s) => !removed.has(s.id)) ?? null);
    setSelected((prev) => new Set([...prev].filter((id) => !removed.has(id))));
    const failed = ids.length - removed.size;
    if (failed > 0) {
      setActionError(
        `Couldn't delete ${failed === ids.length ? "the sessions" : plural(failed, "session")}. Try again.`
      );
    }
    if (removed.size > 0) setDeletedCount(removed.size);
    setConfirmDelete(false);
    setDeleting(false);
  };

  return (
    <AccountShell
      actions={
        <>
          <Link
            className={cn(
              buttonVariants({ size: "sm", variant: "ghost" }),
              "hidden sm:inline-flex"
            )}
            href="/settings/director"
          >
            <SettingsIcon />
            Director settings
          </Link>
          <Link className={buttonVariants({ size: "sm", variant: "outline" })} href={all ? "/director" : "/director/all"}>
            {all ? "New director session" : "All sessions"}
          </Link>
        </>
      }
      overview={overview}
      title={all ? "Director sessions" : sessionId ? list?.find((row) => row.id === sessionId)?.title ?? "Director" : "New director session"}
      sidebar={
        <nav aria-label="Director sessions" className="mt-3 border-t pt-3">
          <Link className="flex items-center gap-2 rounded-md px-2 py-1.5 font-medium text-sm hover:bg-sidebar-accent" href="/director">
            <PlusIcon className="size-4" /> New director session
          </Link>
          {!all && (actionError || error) && <p role="alert" className="text-destructive text-xs">{actionError || error}</p>}
          {pinned.length > 0 && group("Pinned", pinned)}
          {list && group("Recent", list.filter((row) => !row.archivedAt && !row.pinnedAt))}
        </nav>
      }
    >
      {!all ? (
        children
      ) : (
        <>
          <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6">
            <p className="max-w-2xl text-muted-foreground text-sm">
              Every conversation with your director, newest first. The director acts as you across
              the workspaces you can open; tick sessions here to delete them together.
            </p>

            {error && <p className="text-destructive text-sm">{error}</p>}
            {actionError && (
              <p className="text-destructive text-sm" role="alert">
                {actionError}
              </p>
            )}
            {deletedCount !== null && (
              <p className="text-muted-foreground text-sm">
                {plural(deletedCount, "session")} deleted permanently.
              </p>
            )}

            {list === null ? (
              !error && (
                <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground text-sm">
                  <Spinner />
                  Loading director sessions…
                </div>
              )
            ) : list.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-12 text-center">
                <SparklesIcon className="size-8 text-muted-foreground" />
                <p className="font-medium text-sm">No director sessions yet</p>
                <p className="max-w-sm text-muted-foreground text-sm">
                  Start one to ask about every workspace you can open. It shows up here.
                </p>

              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-muted/30 px-3 py-2">
                  <label className="flex cursor-pointer items-center gap-2 text-sm">
                    <input
                      checked={allSelected}
                      className="size-4 shrink-0 accent-primary"
                      disabled={deleting}
                      onChange={toggleAll}
                      ref={selectAllRef}
                      type="checkbox"
                    />
                    Select all
                  </label>
                  <span className="text-muted-foreground text-xs tabular-nums">
                    {selectedCount > 0 ? `${selectedCount} selected` : `${list.length} total`}
                  </span>
                  {selectedCount > 0 && (
                    <div className="ml-auto flex flex-wrap items-center gap-2">
                      <Button
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        disabled={deleting}
                        onClick={() => {
                          setPendingDelete(selectedCount);
                          setConfirmDelete(true);
                        }}
                        size="sm"
                        variant="ghost"
                      >
                        <Trash2Icon className="size-3.5" />
                        Delete selected
                      </Button>
                    </div>
                  )}
                </div>

                <ul className="divide-y border-y">
                  {list.map((session) => {
                    const state = directorSessionState(session);
                    const checked = selected.has(session.id);
                    return (
                      <li
                        className={cn("flex items-center gap-3 px-3 py-2.5", checked && "bg-muted/40")}
                        key={session.id}
                      >
                        <input
                          aria-label={`Select "${session.title}"`}
                          checked={checked}
                          className="size-4 shrink-0 accent-primary"
                          disabled={deleting}
                          onChange={() => toggle(session.id)}
                          type="checkbox"
                        />
                        {state.icon}
                        {state.label && <span className="sr-only">{state.label}</span>}
                        <Link
                          className="group min-w-0 flex-1"
                          href={`/director/${encodeURIComponent(session.id)}`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm group-hover:underline">
                            <span className="truncate">
                              {session.archivedAt && "Archived · "}{session.title}
                            </span>
                            {session.autonomy === "automatic" && (
                              <AutonomyIcon value={session.autonomy} />
                            )}
                          </span>
                          {state.detail && (
                            <span
                              className={cn(
                                "block truncate text-xs",
                                session.status === "failed"
                                  ? "text-destructive"
                                  : "text-muted-foreground"
                              )}
                              title={state.detail}
                            >
                              {state.detail}
                            </span>
                          )}
                        </Link>
                        <time
                          className="hidden shrink-0 text-muted-foreground text-xs tabular-nums sm:block"
                          dateTime={session.updatedAt}
                        >
                          {WHEN.format(new Date(session.updatedAt))}
                        </time>
                        {archiveButton(session)}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>

          <Dialog
            onOpenChange={(open) => !open && !deleting && setConfirmDelete(false)}
            open={confirmDelete}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  Delete {pendingDelete === 1 ? "this session" : `${pendingDelete} sessions`}{" "}
                  permanently?
                </DialogTitle>
                <DialogDescription>
                  {pendingDelete === 1
                    ? "The director session and its messages and runs are deleted for good."
                    : `The ${pendingDelete} selected director sessions and their messages and runs are deleted for good.`}{" "}
                  This can&apos;t be undone.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose render={<Button disabled={deleting} variant="outline" />}>
                  Cancel
                </DialogClose>
                <Button disabled={deleting} onClick={() => void remove()} variant="destructive">
                  {deleting && <Spinner className="size-3.5" />}
                  Delete permanently
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </AccountShell>
  );
}

/**
 * The icon next to a director session's title, and the line under it: the
 * same visual language as a workspace session's state in its sidebar.
 */
function directorSessionState(session: DirectorSessionSummary): {
  icon: ReactNode;
  label: string;
  detail: string | null;
} {
  switch (session.status) {
    case "running":
      return {
        icon: <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-sky-500" />,
        label: "Run in progress",
        detail: "Working…",
      };
    case "queued":
      return {
        icon: <CircleDashedIcon className="size-4 shrink-0 text-muted-foreground" />,
        label: "Run queued",
        detail: session.waiting ?? "Queued",
      };
    case "failed":
      return {
        icon: <CircleXIcon className="size-4 shrink-0 text-destructive" />,
        label: "Last run failed",
        detail: session.error ?? "The last turn failed.",
      };
    default:
      return {
        icon: <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />,
        label: "",
        detail: null,
      };
  }
}
