import { ArchiveIcon, MessageSquareIcon, PinIcon, PlusIcon, Trash2Icon } from "lucide-react";
import Link from "@/lib/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { PageHeader } from "@/components/page-header";
import { AutonomyIcon } from "@/components/director/autonomy-menu";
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
import { ALL, WorkspaceSelect } from "@/components/workspaces/workspace-select";
import { cn } from "@/lib/utils";
import { sessionHref, sessionsHref } from "@/lib/workspaces/links";
import { DIRECTOR } from "@/lib/workspaces/workspace-choice";

import { SessionOrigin } from "./session-origin";
import { sessionState } from "./session-state";
import { sortSessions, useSessions } from "./sessions-provider";

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * Where the sidebar's **View all** goes: every session of the user, in any
 * workspace and with the director, with a filter for one of them and checkboxes for archiving or deleting many at once. The sidebar itself lists
 * only the last 20 recent sessions; nothing else about the sessions changes
 * here, so a row still opens its conversation.
 */
export function AllSessionsScreen() {
  const { sessions, error, refresh, archiveSessions, deleteSessions } = useSessions();
  /** The workspace (or director) whose sessions are listed; `ALL` lists every one. */
  const [filter, setFilter] = useState(ALL);
  /** Ids the user ticked; an id that leaves the list is ignored, not acted on. */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"archive" | "delete" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** What the last bulk archive or delete did, with a pointer to the archived list. */
  const [notice, setNotice] = useState<{
    count: number;
    action: "archived" | "deleted";
  } | null>(null);
  /** The delete dialog is up: the selected sessions go for good if confirmed. */
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** How many sessions the open delete dialog names, kept while it fades out. */
  const [pendingDelete, setPendingDelete] = useState(0);
  const selectAllRef = useRef<HTMLInputElement>(null);

  // Re-read the list when the screen opens, so the states behind the icons are
  // current; the sidebar's poll keeps it fresh while it stays open.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const list = useMemo(() => {
    if (!sessions) return null;
    const shown = sessions.filter((session) =>
      filter === ALL ||
      (filter === DIRECTOR ? session.kind === "director" : session.workspace?.slug === filter)
    );
    return sortSessions(shown);
  }, [filter, sessions]);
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
    setNotice(null);
    setSelected(allSelected ? new Set() : new Set(list?.map((s) => s.id) ?? []));
  };

  /** Only ids still on the list: a session that left it is never acted on. */
  const selectedIds = () =>
    (list ?? []).filter((s) => selected.has(s.id)).map((s) => s.id);

  const clearSelection = () => {
    setSelected(new Set());
    setConfirmDelete(false);
  };

  const archive = async () => {
    if (selectedCount === 0) return;
    const ids = selectedIds();
    setBusy("archive");
    setActionError(null);
    setNotice(null);
    try {
      const count = await archiveSessions(ids);
      setSelected(new Set());
      setNotice({ count, action: "archived" });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Couldn't archive the sessions.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (selectedCount === 0) return;
    const ids = selectedIds();
    setBusy("delete");
    setActionError(null);
    setNotice(null);
    try {
      const count = await deleteSessions(ids);
      clearSelection();
      setNotice({ count, action: "deleted" });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Couldn't delete the sessions.");
    } finally {
      setBusy(null);
    }
  };

  const summary = (count: number) => (count === 1 ? "1 session" : `${count} sessions`);

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="All sessions">
        <Link
          className={buttonVariants({ size: "sm" })}
          href={sessionsHref}
        >
          <PlusIcon />
          New session
        </Link>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6">
          <p className="max-w-2xl text-muted-foreground text-sm">
            Every session of your workspaces and your director, newest first. The sidebar lists the last 20 recent
            ones; tick sessions here to archive or delete them together.{" "}
            <Link
              className="underline underline-offset-2 hover:text-foreground"
              href={"/settings/archived-sessions"}
            >
              Archived sessions
            </Link>
          </p>

          {error && <p className="text-destructive text-sm">{error}</p>}
          {actionError && (
            <p className="text-destructive text-sm" role="alert">
              {actionError}
            </p>
          )}
          {notice && (
            <p className="text-muted-foreground text-sm">
              {summary(notice.count)}{" "}
              {notice.action === "archived" ? "archived." : "deleted permanently."}{" "}
              {notice.action === "archived" && (
                <Link
                  className="underline underline-offset-2 hover:text-foreground"
                  href={"/settings/archived-sessions"}
                >
                  View archived
                </Link>
              )}
            </p>
          )}

          {sessions !== null && sessions.length > 0 && (
            <WorkspaceSelect
              all="All sessions"
              className="border-border"
              create={false}
              director
              disabled={busy !== null}
              onChange={(next) => {
                setFilter(next);
                setSelected(new Set());
                setNotice(null);
              }}
              value={filter}
            />
          )}

          {list === null ? (
            !error && (
              <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground text-sm">
                <Spinner />
                Loading sessions…
              </div>
            )
          ) : list.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-12 text-center">
              <MessageSquareIcon className="size-8 text-muted-foreground" />
              <p className="font-medium text-sm">
                {filter === ALL ? "No sessions yet" : "No sessions here yet"}
              </p>
              <p className="max-w-sm text-muted-foreground text-sm">
                Start a session and it shows up here, ready to be archived or deleted.
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-muted/30 px-3 py-2">
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    checked={allSelected}
                    className="size-4 shrink-0 accent-primary"
                    disabled={busy !== null}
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
                      disabled={busy !== null}
                      onClick={() => void archive()}
                      size="sm"
                      variant="outline"
                    >
                      {busy === "archive" ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <ArchiveIcon className="size-3.5" />
                      )}
                      Archive selected
                    </Button>
                    <Button
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={busy !== null}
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
                  const state = sessionState(session);
                  const checked = selected.has(session.id);
                  return (
                    <li
                      className={cn(
                        "flex items-center gap-3 px-3 py-2.5",
                        checked && "bg-muted/40"
                      )}
                      key={session.id}
                    >
                      <input
                        aria-label={`Select "${session.title}"`}
                        checked={checked}
                        className="size-4 shrink-0 accent-primary"
                        disabled={busy !== null}
                        onChange={() => toggle(session.id)}
                        type="checkbox"
                      />
                      {state.icon}
                      {state.label && <span className="sr-only">{state.label}</span>}
                      <Link
                        className="min-w-0 flex-1 truncate font-medium text-sm hover:underline"
                        href={sessionHref(session.id)}
                      >
                        {session.title}
                      </Link>
                      {session.kind === "director" && session.autonomy === "automatic" && (
                        <AutonomyIcon value={session.autonomy} />
                      )}
                      <SessionOrigin session={session} />
                      {session.pinnedAt && (
                        <span
                          className="flex shrink-0 items-center text-muted-foreground"
                          title="Pinned"
                        >
                          <PinIcon className="size-3.5" />
                          <span className="sr-only">Pinned</span>
                        </span>
                      )}
                      <time
                        className="hidden shrink-0 text-muted-foreground text-xs tabular-nums sm:block"
                        dateTime={session.updatedAt}
                      >
                        {WHEN.format(new Date(session.updatedAt))}
                      </time>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      </div>

      <Dialog
        onOpenChange={(open) => !open && busy !== "delete" && setConfirmDelete(false)}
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
                ? "The session and its messages, files and runs are deleted for good."
                : `The ${pendingDelete} selected sessions and their messages, files and runs are deleted for good.`}{" "}
              This can&apos;t be undone; archive them instead to keep them.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button disabled={busy === "delete"} variant="outline" />}>
              Cancel
            </DialogClose>
            <Button
              disabled={busy === "delete"}
              onClick={() => void remove()}
              variant="destructive"
            >
              {busy === "delete" && <Spinner className="size-3.5" />}
              Delete permanently
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}
