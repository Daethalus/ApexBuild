import { ArchiveIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import Link from "@/lib/link";
import { useEffect, useState } from "react";

import { SettingsPageHeader } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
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
import { sessionsApi } from "@/lib/sessions/client";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { SessionSummary } from "@apex/protocol/sessions";

import { useSessions } from "../sessions/sessions-provider";

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const formatWhen = (iso?: string | null) => (iso ? WHEN.format(new Date(iso)) : "—");

/**
 * Settings → Archived sessions: every session the user archived in this
 * workspace, newest first. Archiving is the sidebar's default action now;
 * this page is where an archived session is restored or deleted for good.
 */
export function ArchivedSessionsSettings() {
  const workspace = useWorkspaceSlug();
  const { refresh } = useSessions();
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The session whose restore or delete request is in flight. */
  const [busy, setBusy] = useState<string | null>(null);
  /** The session the user asked to delete for good; the dialog confirms it. */
  const [confirmDelete, setConfirmDelete] = useState<SessionSummary | null>(null);

  useEffect(() => {
    let cancelled = false;
    sessionsApi.listArchived(workspace).then(
      (list) => {
        if (cancelled) return;
        setSessions(list);
        setError(null);
      },
      (err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load archived sessions");
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  const restore = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await sessionsApi.unarchive(workspace, id);
      setSessions((prev) => prev?.filter((s) => s.id !== id) ?? null);
      // The session is back in the sidebar.
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't restore the session.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!confirmDelete) return;
    const id = confirmDelete.id;
    setBusy(id);
    setError(null);
    try {
      await sessionsApi.remove(workspace, id);
      setSessions((prev) => prev?.filter((s) => s.id !== id) ?? null);
      setConfirmDelete(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't delete the session.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <SettingsPageHeader slug="archived-sessions" />

      <p className="mb-6 text-muted-foreground text-sm">
        Archiving hides a session from the sidebar without deleting it. Restore it to keep
        chatting where you left off, or delete it permanently when you no longer need it.
      </p>

      {error && (
        <p className="mb-3 text-destructive text-sm" role="alert">
          {error}
        </p>
      )}

      {sessions === null ? (
        !error && (
          <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground text-sm">
            <Spinner />
            Loading archived sessions…
          </div>
        )
      ) : sessions.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-12 text-center">
          <ArchiveIcon className="size-8 text-muted-foreground" />
          <p className="font-medium text-sm">No archived sessions</p>
          <p className="max-w-sm text-muted-foreground text-sm">
            Sessions you archive from the sidebar&apos;s menu show up here, ready to be
            restored or deleted for good.
          </p>
        </div>
      ) : (
        <ul className="divide-y border-y">
          {sessions.map((session) => (
            <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3" key={session.id}>
              <ArchiveIcon className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <Link
                  className="block truncate font-medium text-sm hover:underline"
                  href={workspaceHref(workspace, `/sessions/${session.id}`)}
                >
                  {session.title}
                </Link>
                <p className="truncate text-muted-foreground text-xs">
                  Archived {formatWhen(session.archivedAt)} · Created{" "}
                  {formatWhen(session.createdAt)}
                </p>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <Button
                  disabled={busy === session.id}
                  onClick={() => void restore(session.id)}
                  size="sm"
                  variant="outline"
                >
                  {busy === session.id ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <Undo2Icon className="size-3.5" />
                  )}
                  Restore
                </Button>
                <Button
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={busy === session.id}
                  onClick={() => setConfirmDelete(session)}
                  size="sm"
                  variant="ghost"
                >
                  <Trash2Icon className="size-3.5" />
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        open={confirmDelete !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this session permanently?</DialogTitle>
            <DialogDescription>
              “{confirmDelete?.title}” and its messages, files and runs are deleted for good.
              This can&apos;t be undone.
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
    </>
  );
}
