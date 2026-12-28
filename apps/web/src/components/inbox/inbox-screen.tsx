import {
  ArchiveIcon,
  ArrowLeftIcon,
  CheckCheckIcon,
  InboxIcon,
  Undo2Icon,
} from "lucide-react";
import Link from "@/lib/link";
import { useCallback, useEffect, useState } from "react";

import { MessageResponse } from "@/components/ai-elements/message";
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
import type { ArchivedInboxResponse, InboxActionRequest, InboxItem, InboxResponse } from "@/lib/inbox/types";
import { kindMeta } from "@/lib/inbox/kinds";
import { cn } from "@/lib/utils";
import { sessionHref, workspaceHome } from "@/lib/workspaces/links";

import { PageHeader } from "../page-header";
import { ALL, WorkspaceSelect } from "../workspaces/workspace-select";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import { INBOX_CHANGE } from "./inbox-provider";

const filters = [
  { id: "all", label: "All" },
  { id: "unread", label: "Unread" },
  { id: "action", label: "Needs action" },
] as const;

type Filter = (typeof filters)[number]["id"];

/** What the "Needs action" filter keeps: items that ask something of you. */
const needsAction = (i: InboxItem) =>
  i.kind === "approval" || i.kind === "review" || i.kind === "failure" || i.kind === "mention";

const notify = () => window.dispatchEvent(new Event(INBOX_CHANGE));

const readArchived = () =>
  request<ArchivedInboxResponse>("/api/inbox?archived=true").then((data) => data.items);

/** The user's one inbox: the notifications of every workspace, with a filter for one of them. */
export function InboxScreen({
  openItemId,
  initialArchived = false,
  initialWorkspace,
}: {
  openItemId?: string | null;
  /** `?archived=true` opens the archived notifications instead of the inbox. */
  initialArchived?: boolean;
  /** `?workspace=` shows only that workspace's at first; its slug. */
  initialWorkspace?: string | null;
}) {
  const { workspaces } = useWorkspaces();
  const [chosen, setChosen] = useState(initialWorkspace ?? ALL);
  /** The one workspace shown; without it all are, also when the chosen one is gone. */
  const workspace = workspaces?.find(({ slug }) => slug === chosen);
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  /** `?item=` opens that item, e.g. from a desktop notification. */
  const [selectedId, setSelectedId] = useState<string | null>(openItemId ?? null);
  const [error, setError] = useState<string | null>(null);
  /** The archive-all confirmation dialog is open. */
  const [confirmArchiveAll, setConfirmArchiveAll] = useState(false);
  /** The archive-all request is in flight. */
  const [archivingAll, setArchivingAll] = useState(false);
  /** The "Archived" view is showing instead of the inbox. */
  const [showArchived, setShowArchived] = useState(initialArchived);
  /** The archived items; `null` until the view is first opened. */
  const [archivedItems, setArchivedItems] = useState<InboxItem[] | null>(null);
  const [archivedError, setArchivedError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await request<InboxResponse>("/api/inbox");
      setItems(data.items);
      setError(null);
    } catch (error) {
      setItems([]);
      setError(error instanceof Error ? error.message : "Could not load the inbox.");
    }
  }, []);

  const loadArchived = useCallback(async () => {
    try {
      setArchivedItems(await readArchived());
      setArchivedError(null);
    } catch (error) {
      setArchivedItems([]);
      setArchivedError(
        error instanceof Error ? error.message : "Could not load archived notifications."
      );
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    request<InboxResponse>("/api/inbox").then(
      (data) => {
        if (cancelled) return;
        // A notification's `?item=` also opens it read, like clicking its row.
        const open = openItemId ? data.items.find((item) => item.id === openItemId) : undefined;
        if (open?.unread) {
          request(`/api/inbox/${open.id}`, {
            method: "PATCH",
            body: JSON.stringify({ unread: false }),
          })
            .catch(() => {})
            .finally(notify);
          setItems(
            data.items.map((item) => (item.id === open.id ? { ...item, unread: false } : item))
          );
        } else {
          setItems(data.items);
        }
        setError(null);
      },
      (error) => {
        if (cancelled) return;
        setItems([]);
        setError(error instanceof Error ? error.message : "Could not load the inbox.");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [openItemId]);

  useEffect(() => {
    if (!showArchived) return;
    let cancelled = false;
    readArchived().then(
      (items) => {
        if (cancelled) return;
        setArchivedItems(items);
        setArchivedError(null);
      },
      (error) => {
        if (cancelled) return;
        setArchivedItems([]);
        setArchivedError(
          error instanceof Error ? error.message : "Could not load archived notifications."
        );
      }
    );
    return () => {
      cancelled = true;
    };
  }, [showArchived]);

  /** What the workspace filter keeps: only those are listed, counted and changed. */
  const shown = (i: InboxItem) => !workspace || i.workspace.id === workspace.id;
  const inbox = items?.filter(shown) ?? [];
  const archivedShown = archivedItems?.filter(shown) ?? [];
  const allItems = showArchived ? archivedItems : items;
  const visible = showArchived
    ? archivedShown
    : inbox.filter((i) =>
        filter === "unread" ? i.unread : filter === "action" ? needsAction(i) : true
      );
  const selected = allItems?.find((i) => i.id === selectedId) ?? null;
  const unread = inbox.filter((i) => i.unread).length;

  const changeAll = (action: InboxActionRequest["action"]) =>
    request("/api/inbox", {
      method: "PATCH",
      body: JSON.stringify({ action, workspace: workspace?.slug } satisfies InboxActionRequest),
    });

  const showInbox = () => {
    setShowArchived(false);
    setSelectedId(null);
  };

  const showArchive = () => {
    setShowArchived(true);
    setSelectedId(null);
  };

  const select = (id: string) => {
    setSelectedId(id);
    const item = allItems?.find((i) => i.id === id);
    if (!item?.unread || showArchived) return;
    setItems((prev) => prev?.map((i) => (i.id === id ? { ...i, unread: false } : i)) ?? prev);
    request(`/api/inbox/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ unread: false }),
    })
      .catch(() => void load())
      .finally(notify);
  };

  const archive = (id: string) => {
    setItems((prev) => prev?.filter((i) => i.id !== id) ?? prev);
    // An archived item belongs in the archived view, which may be open next.
    setArchivedItems(null);
    setSelectedId(null);
    request(`/api/inbox/${id}`, { method: "DELETE" })
      .catch(() => void load())
      .finally(notify);
  };

  /** Put an archived item back in the inbox. */
  const restore = (id: string) => {
    setArchivedItems((prev) => prev?.filter((i) => i.id !== id) ?? prev);
    setSelectedId(null);
    request(`/api/inbox/${id}/restore`, { method: "POST" })
      .catch(() => void loadArchived())
      .finally(() => {
        // It is in the inbox again: reload the list behind the archived view.
        void load();
        notify();
      });
  };

  const markAllRead = () => {
    setItems((prev) => prev?.map((i) => (shown(i) ? { ...i, unread: false } : i)) ?? prev);
    changeAll("read-all")
      .catch(() => void load())
      .finally(notify);
  };

  /** Empty the inbox, or one workspace's part, in one go. A failed request
   *  reloads the list, so nothing is lost from view silently. */
  const archiveAll = async () => {
    setArchivingAll(true);
    try {
      await changeAll("archive-all");
      setItems((prev) => prev?.filter((i) => !shown(i)) ?? prev);
      // The archived view was read before these items joined it.
      setArchivedItems(null);
      setSelectedId(null);
    } catch {
      await load();
    } finally {
      setArchivingAll(false);
      setConfirmArchiveAll(false);
      notify();
    }
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title={showArchived ? "Archived notifications" : "Inbox"}>
        {!showArchived && (
          <>
            <Button disabled={unread === 0} onClick={markAllRead} size="sm" variant="outline">
              <CheckCheckIcon className="size-4" />
              Mark all read
            </Button>
            <Button
              disabled={inbox.length === 0}
              onClick={() => setConfirmArchiveAll(true)}
              size="sm"
              variant="outline"
            >
              <ArchiveIcon className="size-4" />
              Archive all
            </Button>
          </>
        )}
      </PageHeader>

      <div className="flex min-h-0 flex-1">
        {/* List */}
        <section
          className={cn(
            "flex w-full min-w-0 flex-col border-r lg:w-96 lg:shrink-0",
            selected && "hidden lg:flex"
          )}
        >
          <div className="flex flex-wrap gap-1 border-b p-2">
            {showArchived ? (
              <>
                <Button onClick={showInbox} size="sm" variant="ghost">
                  <ArrowLeftIcon className="size-4" />
                  Inbox
                </Button>
                <span className="ml-auto self-center pr-1 text-muted-foreground text-xs tabular-nums">
                  {archivedItems === null
                    ? "Loading…"
                    : `${archivedShown.length} archived`}
                </span>
              </>
            ) : (
              <>
                {filters.map((f) => (
                  <Button
                    key={f.id}
                    onClick={() => setFilter(f.id)}
                    size="sm"
                    variant={filter === f.id ? "secondary" : "ghost"}
                  >
                    {f.label}
                    {f.id === "unread" && unread > 0 && (
                      <span className="text-muted-foreground tabular-nums">{unread}</span>
                    )}
                  </Button>
                ))}
                <Button
                  className="ml-auto"
                  onClick={showArchive}
                  size="sm"
                  title="View archived notifications"
                  variant="ghost"
                >
                  <ArchiveIcon className="size-4" />
                  Archived
                </Button>
              </>
            )}
            {(workspaces?.length ?? 0) > 1 && (
              <WorkspaceSelect
                all="All workspaces"
                className="w-full justify-start border-border"
                create={false}
                onChange={(next) => {
                  setChosen(next);
                  setSelectedId(null);
                }}
                value={workspace?.slug ?? ALL}
              />
            )}
          </div>

          {visible.length === 0 ? (
            allItems === null ? (
              <div className="flex flex-1 items-center justify-center gap-2 p-8 text-muted-foreground text-sm">
                <Spinner />
                {showArchived ? "Loading archived notifications…" : "Loading inbox…"}
              </div>
            ) : (
              <EmptyState
                text={
                  (showArchived ? archivedError : error) ??
                  (showArchived
                    ? "No archived notifications. Items you archive show up here."
                    : "Nothing here — you're all caught up.")
                }
              />
            )
          ) : (
            <ul className="flex-1 divide-y overflow-y-auto">
              {visible.map((item) => (
                <li key={item.id}>
                  <InboxRow
                    active={item.id === selectedId}
                    archived={showArchived}
                    item={item}
                    onClick={() => select(item.id)}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Detail */}
        <section className={cn("min-w-0 flex-1 flex-col", selected ? "flex" : "hidden lg:flex")}>
          {selected ? (
            <InboxDetail
              archived={showArchived}
              item={selected}
              onArchive={() => archive(selected.id)}
              onRestore={() => restore(selected.id)}
              onBack={() => setSelectedId(null)}
            />
          ) : (
            <EmptyState text="Select an item to read it." />
          )}
        </section>
      </div>

      <Dialog
        onOpenChange={(open) => !open && !archivingAll && setConfirmArchiveAll(false)}
        open={confirmArchiveAll}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {workspace ? `Archive all of ${workspace.name}'s items?` : "Archive the whole inbox?"}
            </DialogTitle>
            <DialogDescription>
              {inbox.length === 1
                ? "The item leaves the inbox."
                : `All ${inbox.length} items leave the inbox.`}{" "}
              Apex keeps the notifications: open <strong>Archived</strong> to read or restore
              them.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button disabled={archivingAll} variant="outline" />}>
              Cancel
            </DialogClose>
            <Button disabled={archivingAll} onClick={() => void archiveAll()}>
              {archivingAll && <Spinner className="size-3.5" />}
              Archive all
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function InboxRow({
  item,
  active,
  archived,
  onClick,
}: {
  item: InboxItem;
  active: boolean;
  /** Show when it was archived rather than when it arrived. */
  archived: boolean;
  onClick: () => void;
}) {
  const meta = kindMeta[item.kind];
  const Icon = meta.icon;

  return (
    <button
      className={cn(
        "flex w-full gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50",
        active && "bg-muted"
      )}
      onClick={onClick}
      type="button"
    >
      <span className={cn("mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md", meta.tone)}>
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className={cn("truncate text-sm", item.unread ? "font-semibold" : "font-medium")}>
            {item.title}
          </span>
          <span className="ml-auto shrink-0 text-muted-foreground text-xs">
            {relativeTime(archived && item.archivedAt ? item.archivedAt : item.when)}
          </span>
        </span>
        <span className="mt-0.5 block truncate text-muted-foreground text-xs">
          {item.workspace.name} · {item.from} · {item.preview}
        </span>
      </span>
      {item.unread && (
        <span aria-label="Unread" className="mt-2 size-2 shrink-0 rounded-full bg-sky-500" />
      )}
    </button>
  );
}

function InboxDetail({
  item,
  archived,
  onBack,
  onArchive,
  onRestore,
}: {
  item: InboxItem;
  /** The item is in the archived view: offer Restore instead of Archive. */
  archived: boolean;
  onBack: () => void;
  onArchive: () => void;
  onRestore: () => void;
}) {
  const meta = kindMeta[item.kind];
  const Icon = meta.icon;


  return (
    <>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
        <Button aria-label="Back to inbox" className="lg:hidden" onClick={onBack} size="icon-sm" variant="ghost">
          <ArrowLeftIcon className="size-4" />
        </Button>
        <span className={cn("flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium text-xs", meta.tone)}>
          <Icon className="size-3.5" />
          {meta.label}
        </span>
        <Button className="ml-auto" onClick={archived ? onRestore : onArchive} size="sm" variant="ghost">
          {archived ? <Undo2Icon className="size-4" /> : <ArchiveIcon className="size-4" />}
          {archived ? "Restore" : "Archive"}
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto">
        <article className="mx-auto max-w-2xl space-y-5 px-6 py-6">
          <header className="space-y-1">
            <h2 className="font-semibold text-xl">{item.title}</h2>
            <p className="text-muted-foreground text-sm">
              From {item.from} in{" "}
              <Link className="hover:text-foreground hover:underline" href={workspaceHome(item.workspace.slug)}>
                {item.workspace.name}
              </Link>{" "}
              · {relativeTime(item.when)}
              {archived && item.archivedAt
                ? ` · archived ${relativeTime(item.archivedAt)}`
                : ""}
            </p>
          </header>

          <MessageResponse className="text-sm">{item.body}</MessageResponse>

          {item.actions && !archived && (
            <div className="flex flex-wrap gap-2">
              {item.actions.map((action, i) => (
                <Button key={action} onClick={onArchive} size="sm" variant={i === 0 ? "default" : "outline"}>
                  {action}
                </Button>
              ))}
            </div>
          )}

          {item.sessionId && item.sessionTitle !== undefined && (
            <Link
              className={cn(buttonVariants({ size: "sm", variant: "link" }), "px-0")}
              href={sessionHref(item.sessionId)}
            >
              Open session: {item.sessionTitle} →
            </Link>
          )}
        </article>
      </div>
    </>
  );
}

function EmptyState({ text }: { text: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-muted-foreground text-sm">
      <InboxIcon className="size-8" />
      {text}
    </div>
  );
}

/** "2m", "3h", "2d", then a date. */
function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
