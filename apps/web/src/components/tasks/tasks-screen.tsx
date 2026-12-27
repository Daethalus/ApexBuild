import {
  ArchiveIcon,
  EllipsisIcon,
  ListFilterIcon,
  ListIcon,
  ListTodoIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  SquareKanbanIcon,
  TagIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { tasksApi } from "@/lib/tasks/client";
import { usePreference } from "@/lib/use-preference";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import { cn } from "@/lib/utils";
import type { WorkspaceMember } from "@/lib/workspaces/types";
import type {
  Task,
  TaskLabel,
  TaskSession,
  TaskStatus,
  UpdateTaskRequest,
} from "@apex/protocol/tasks";

import { PageHeader } from "../page-header";
import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaceMembers } from "../workspaces/use-workspace-members";
import { type TaskLabelsApi, useHotkey, useTaskLabels } from "./hooks";
import { memberRef } from "./task-pickers";
import { QuickAdd, TaskCard } from "./task-card";
import { LabelDot, ManageLabelsDialog } from "./task-labels";
import {
  MemberAvatar,
  EMPTY_FILTERS,
  filterCount,
  matchesFilters,
  messageOf,
  ORDER_LABELS,
  PRIORITY_META,
  PRIORITY_ORDER,
  PriorityIcon,
  STATUS_META,
  STATUS_ORDER,
  StatusIcon,
  sortTasks,
  type TaskFilters,
  type TaskOrder,
  withTaskPatch,
} from "./task-meta";
import { TaskRow } from "./task-row";
import { TaskSessionsProvider } from "./task-session-meta";

const VIEWS = ["board", "list"] as const;
const ORDERS = ["priority", "updated", "created"] as const satisfies readonly TaskOrder[];
const TOGGLE = ["hide", "show"] as const;

export function TasksScreen() {
  const workspace = useWorkspaceSlug();
  const router = useRouter();
  const [tasks, setTasks] = useState<Task[] | null>(null);
  /** Sessions of the tasks a manager works on, by task id (docs/task-sessions.md). */
  const [sessions, setSessions] = useState<Record<string, TaskSession>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** What a bulk archive or restore did, dismissed after a moment. */
  const [notice, setNotice] = useState<string | null>(null);
  /** The column whose tasks a bulk archive or restore is working on. */
  const [archiving, setArchiving] = useState<TaskStatus | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  /** The workspace's members: who tasks are assigned to. */
  const { members, byId } = useWorkspaceMembers();
  const { user } = useCurrentUser();
  const labels = useTaskLabels();
  /** "Manage labels" is open. */
  const [managingLabels, setManagingLabels] = useState(false);
  const [view, setView] = usePreference("apex.tasks.view", "board", VIEWS);
  const [order, setOrder] = usePreference("apex.tasks.order", "priority", ORDERS);
  const [cancelled, setCancelled] = usePreference("apex.tasks.cancelled", "hide", TOGGLE);
  const [showArchived, setShowArchived] = usePreference("apex.tasks.archived", "hide", TOGGLE);
  const [filters, setFilters] = useState<TaskFilters>(EMPTY_FILTERS);
  const searchRef = useRef<HTMLInputElement>(null);
  // A label deleted while it was a filter stops filtering.
  const labelsById = labels.byId;
  const labelsLoaded = labels.labels !== null;
  const activeFilters = useMemo<TaskFilters>(
    () =>
      labelsLoaded
        ? {
            ...filters,
            labels: filters.labels.filter((id) => id === "none" || labelsById.has(id)),
          }
        : filters,
    [filters, labelsById, labelsLoaded]
  );

  // Runs again whenever the page is shown, so changes made on a task's page
  // show up when coming back to the board. Archived tasks are only read when
  // they are shown, so a board full of old work doesn't pay for them.
  useEffect(() => {
    let cancelled = false;
    tasksApi.board(workspace, { includeArchived: showArchived === "show" }).then(
      (board) => {
        if (cancelled) return;
        setTasks(board.tasks);
        setSessions(board.sessions ?? {});
        setLoadError(null);
      },
      (err) => {
        if (!cancelled) setLoadError(messageOf(err, "Could not load tasks."));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [reloadKey, workspace, showArchived]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const reload = () => {
    setError(null);
    setLoadError(null);
    setReloadKey((k) => k + 1);
  };

  useHotkey("c", (event) => {
    event.preventDefault();
    router.push(workspaceHref(workspace, "/tasks/new"));
  });
  useHotkey("/", (event) => {
    event.preventDefault();
    searchRef.current?.focus();
  });

  const statuses = STATUS_ORDER.filter((s) => s !== "cancelled" || cancelled === "show");

  const grouped = useMemo(() => {
    const byStatus = Object.fromEntries(STATUS_ORDER.map((s) => [s, [] as Task[]])) as Record<
      TaskStatus,
      Task[]
    >;
    for (const task of sortTasks(tasks ?? [], order)) {
      // The server leaves archived tasks out unless they are shown; a task
      // archived from the board goes without a reload.
      if (showArchived === "hide" && task.archivedAt) continue;
      if (matchesFilters(task, activeFilters)) byStatus[task.status].push(task);
    }
    return byStatus;
  }, [tasks, order, activeFilters, showArchived]);

  /** How many of the loaded tasks have each label, for "Manage labels". */
  const labelUsage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks ?? []) {
      for (const id of task.labelIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [tasks]);

  /** A deleted label came off every task on the server; take it off the ones shown. */
  const labelDeleted = useCallback((labelId: string) => {
    setTasks(
      (prev) =>
        prev?.map((task) =>
          task.labelIds.includes(labelId)
            ? { ...task, labelIds: task.labelIds.filter((id) => id !== labelId) }
            : task
        ) ?? null
    );
  }, []);

  /** Apply `patch` right away, then reconcile with the server (or roll back). */
  const patchTask = useCallback(async (task: Task, patch: UpdateTaskRequest) => {
    const optimistic = withTaskPatch(task, patch);
    setTasks((prev) => prev?.map((t) => (t.id === task.id ? optimistic : t)) ?? null);
    setError(null);
    try {
      const { task: updated, start } = await tasksApi.update(workspace, task.id, patch);
      setTasks((prev) => prev?.map((t) => (t.id === updated.id ? updated : t)) ?? null);
      // With `startSession`, assigning yourself starts your manager (docs/task-sessions.md).
      if (start?.status === "started" || start?.status === "busy") {
        const session = start.session;
        setSessions((prev) => ({ ...prev, [task.id]: session }));
      } else if (start?.status === "failed") {
        setError(`Assigned, but the manager didn't start: ${start.message}`);
      }
    } catch (err) {
      setTasks((prev) => prev?.map((t) => (t.id === task.id ? task : t)) ?? null);
      setError(messageOf(err, "Could not update the task."));
    }
  }, [workspace]);

  const createTask = useCallback(
    async (status: TaskStatus, title: string) => {
      const { task: created } = await tasksApi.create(workspace, { title, status });
      setTasks((prev) => [...(prev ?? []), created]);
    },
    [workspace]
  );

  /**
   * Archive (or restore) every task a column shows. The board sends the ids it
   * displays, so active filters are respected; a bulk archive keeps nothing
   * else about the tasks from changing (see `setTasksArchived`).
   */
  const archiveAll = useCallback(
    async (status: TaskStatus, ids: string[], archived: boolean) => {
      if (!ids.length || archiving) return;
      setArchiving(status);
      setError(null);
      try {
        const { count } = await tasksApi.archiveMany(workspace, { ids, archived });
        if (count) {
          setNotice(
            archived
              ? `Archived ${count} ${count === 1 ? "task" : "tasks"}.`
              : `Restored ${count} ${count === 1 ? "task" : "tasks"}.`
          );
        }
        setReloadKey((key) => key + 1);
      } catch (err) {
        setError(
          messageOf(err, archived ? "Could not archive the tasks." : "Could not restore the tasks.")
        );
      } finally {
        setArchiving(null);
      }
    },
    [archiving, workspace]
  );

  const shown = statuses.reduce((n, s) => n + grouped[s].length, 0);
  const filtering = activeFilters.query.trim() !== "" || filterCount(activeFilters) > 0;

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="Tasks">
        <Link className={buttonVariants({ size: "sm" })} href={workspaceHref(workspace, "/tasks/new")}>
          <PlusIcon />
          New task
          <kbd className="ml-1 hidden rounded border border-primary-foreground/25 px-1 font-mono text-[10px] leading-4 sm:inline">
            C
          </kbd>
        </Link>
      </PageHeader>

      {tasks !== null && tasks.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
          <div className="relative w-full max-w-60 sm:w-60">
            <SearchIcon className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              aria-label="Search tasks"
              className="h-7 pr-7 pl-8 text-[13px]"
              onChange={(e) => {
                // Read now: React may run the updater after the event, when it has no `currentTarget`.
                const query = e.currentTarget.value;
                setFilters((f) => ({ ...f, query }));
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setFilters((f) => ({ ...f, query: "" }));
                  e.currentTarget.blur();
                }
              }}
              placeholder="Search tasks"
              ref={searchRef}
              value={filters.query}
            />
            {!filters.query && (
              <kbd className="-translate-y-1/2 pointer-events-none absolute top-1/2 right-2 rounded border px-1 font-mono text-[10px] text-muted-foreground leading-4">
                /
              </kbd>
            )}
          </div>
          <FilterMenu
            currentUserId={user.id}
            filters={activeFilters}
            members={members}
            labels={labels.labels}
            onChange={setFilters}
          />
          {filtering && (
            <Button onClick={() => setFilters(EMPTY_FILTERS)} size="sm" variant="ghost">
              <XIcon />
              Clear
            </Button>
          )}
          {filtering && (
            <span className="text-muted-foreground text-xs tabular-nums">
              {shown} {shown === 1 ? "task" : "tasks"}
            </span>
          )}

          <div className="ml-auto flex items-center gap-2">
            <Button
              onClick={() => setManagingLabels(true)}
              size="sm"
              title="Create, rename and delete labels"
              variant="outline"
            >
              <TagIcon />
              Labels
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" variant="outline" />}>
                <SlidersHorizontalIcon />
                Display
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Order by</DropdownMenuLabel>
                  <DropdownMenuRadioGroup onValueChange={(v: TaskOrder) => setOrder(v)} value={order}>
                    {ORDERS.map((o) => (
                      <DropdownMenuRadioItem key={o} value={o}>
                        {ORDER_LABELS[o]}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuCheckboxItem
                  checked={cancelled === "show"}
                  onCheckedChange={(checked) => setCancelled(checked ? "show" : "hide")}
                >
                  Show cancelled
                </DropdownMenuCheckboxItem>
                <DropdownMenuCheckboxItem
                  checked={showArchived === "show"}
                  onCheckedChange={(checked) => setShowArchived(checked ? "show" : "hide")}
                >
                  Show archived
                </DropdownMenuCheckboxItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <div aria-label="View" className="flex items-center rounded-lg border p-0.5" role="group">
              {VIEWS.map((v) => {
                const Icon = v === "board" ? SquareKanbanIcon : ListIcon;
                return (
                  <Button
                    aria-label={v === "board" ? "Board view" : "List view"}
                    aria-pressed={view === v}
                    className={cn("h-6 w-7", view === v && "bg-muted text-foreground")}
                    key={v}
                    onClick={() => setView(v)}
                    size="icon-xs"
                    title={v === "board" ? "Board" : "List"}
                    variant="ghost"
                  >
                    <Icon className="size-3.5" />
                  </Button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {error && (
        <div
          className="mx-4 mt-3 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-sm"
          role="alert"
        >
          <span className="min-w-0 flex-1">{error}</span>
          <Button onClick={reload} size="xs" variant="ghost">
            Reload
          </Button>
          <Button aria-label="Dismiss error" onClick={() => setError(null)} size="icon-xs" variant="ghost">
            <XIcon />
          </Button>
        </div>
      )}

      {notice && (
        <div
          className="mx-4 mt-3 flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm"
          role="status"
        >
          <ArchiveIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">{notice}</span>
          <Button aria-label="Dismiss" onClick={() => setNotice(null)} size="icon-xs" variant="ghost">
            <XIcon />
          </Button>
        </div>
      )}

      {tasks === null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          {loadError ? (
            <>
              <p className="max-w-sm text-muted-foreground text-sm">{loadError}</p>
              <Button onClick={reload} size="sm" variant="outline">
                Retry
              </Button>
            </>
          ) : (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner />
              Loading tasks…
            </p>
          )}
        </div>
      ) : tasks.length === 0 ? (
        <EmptyState onShowArchived={showArchived === "show" ? null : () => setShowArchived("show")} />
      ) : (
        <TaskSessionsProvider sessions={sessions}>
          {view === "board" ? (
            <Board
              archiving={archiving}
              grouped={grouped}
              labels={labels}
              members={byId}
              onManageLabels={() => setManagingLabels(true)}
              onArchiveAll={(status, ids, archived) => void archiveAll(status, ids, archived)}
              onCreate={createTask}
              onPatch={(task, patch) => void patchTask(task, patch)}
              onMove={(task, status) => void patchTask(task, { status })}
              showArchived={showArchived === "show"}
              statuses={statuses}
            />
          ) : (
            <TaskList
              archiving={archiving}
              currentUserId={user.id}
              members={members}
              filtering={filtering}
              grouped={grouped}
              labels={labels}
              onManageLabels={() => setManagingLabels(true)}
              onArchiveAll={(status, ids, archived) => void archiveAll(status, ids, archived)}
              onPatch={(task, patch) => void patchTask(task, patch)}
              showArchived={showArchived === "show"}
              statuses={statuses}
            />
          )}
        </TaskSessionsProvider>
      )}

      <ManageLabelsDialog
        labels={labels}
        onDeleted={labelDeleted}
        onOpenChange={setManagingLabels}
        open={managingLabels}
        usage={labelUsage}
      />
    </main>
  );
}

function EmptyState({ onShowArchived }: { onShowArchived: (() => void) | null }) {
  const workspace = useWorkspaceSlug();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
      <div className="flex size-12 items-center justify-center rounded-xl border bg-muted/40">
        <ListTodoIcon className="size-5 text-muted-foreground" />
      </div>
      <div className="space-y-1">
        <h2 className="font-medium">No tasks yet</h2>
        <p className="max-w-sm text-muted-foreground text-sm">
          Track the work for this workspace: plan it in the backlog, assign it to the people
          who own it, let their agents work on it and follow it through review to done.
        </p>
      </div>
      <Link className={buttonVariants({ size: "sm" })} href={workspaceHref(workspace, "/tasks/new")}>
        <PlusIcon />
        Create a task
      </Link>
      <p className="text-muted-foreground text-xs">
        or press{" "}
        <kbd className="rounded border px-1 font-mono text-[10px] leading-4">C</kbd>
      </p>
      {onShowArchived && (
        <button
          className="text-muted-foreground text-xs underline-offset-4 hover:text-foreground hover:underline"
          onClick={onShowArchived}
          type="button"
        >
          Looking for older work? Show archived tasks
        </button>
      )}
    </div>
  );
}

function FilterMenu({
  filters,
  onChange,
  members,
  currentUserId,
  labels,
}: {
  filters: TaskFilters;
  onChange: (update: (filters: TaskFilters) => TaskFilters) => void;
  members: WorkspaceMember[] | null;
  currentUserId: string;
  labels: TaskLabel[] | null;
}) {
  const count = filterCount(filters);
  const toggle = <K extends "priorities" | "assignees" | "labels">(
    key: K,
    value: TaskFilters[K][number]
  ) =>
    onChange((f) => {
      const list = f[key] as string[];
      return {
        ...f,
        [key]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value],
      };
    });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button className={cn(count > 0 && "border-ring/60")} size="sm" variant="outline" />}
      >
        <ListFilterIcon />
        Filter
        {count > 0 && (
          <span className="rounded bg-primary px-1 font-medium text-[10px] text-primary-foreground tabular-nums leading-4">
            {count}
          </span>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[70vh] w-56 overflow-y-auto">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Priority</DropdownMenuLabel>
          {PRIORITY_ORDER.map((p) => (
            <DropdownMenuCheckboxItem
              checked={filters.priorities.includes(p)}
              className="gap-2"
              key={p}
              onCheckedChange={() => toggle("priorities", p)}
            >
              <PriorityIcon priority={p} />
              {PRIORITY_META[p].label}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Assignee</DropdownMenuLabel>
          <DropdownMenuCheckboxItem
            checked={filters.assignees.includes("none")}
            className="gap-2"
            onCheckedChange={() => toggle("assignees", "none")}
          >
            <MemberAvatar member={null} size="xs" />
            No assignee
          </DropdownMenuCheckboxItem>
          {members?.map((member) => (
            <DropdownMenuCheckboxItem
              checked={filters.assignees.includes(member.userId)}
              className="gap-2"
              key={member.userId}
              onCheckedChange={() => toggle("assignees", member.userId)}
            >
              <MemberAvatar member={memberRef(member)} size="xs" />
              <span className="truncate">
                {member.name}
                {member.userId === currentUserId ? " (me)" : ""}
              </span>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Label</DropdownMenuLabel>
          <DropdownMenuCheckboxItem
            checked={filters.labels.includes("none")}
            className="gap-2"
            onCheckedChange={() => toggle("labels", "none")}
          >
            <span
              aria-hidden
              className="inline-block size-2 shrink-0 rounded-full border border-muted-foreground/60 border-dashed"
            />
            No labels
          </DropdownMenuCheckboxItem>
          {labels?.map((label) => (
            <DropdownMenuCheckboxItem
              checked={filters.labels.includes(label.id)}
              className="gap-2"
              key={label.id}
              onCheckedChange={() => toggle("labels", label.id)}
            >
              <LabelDot color={label.color} />
              <span className="truncate">{label.name}</span>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Board({
  statuses,
  grouped,
  members,
  labels,
  onManageLabels,
  onMove,
  onPatch,
  onCreate,
  onArchiveAll,
  archiving,
  showArchived,
}: {
  statuses: TaskStatus[];
  grouped: Record<TaskStatus, Task[]>;
  /** The workspace's members by user id. */
  members: Map<string, WorkspaceMember>;
  labels: TaskLabelsApi;
  onManageLabels: () => void;
  onMove: (task: Task, status: TaskStatus) => void;
  onPatch: (task: Task, patch: UpdateTaskRequest) => void;
  onCreate: (status: TaskStatus, title: string) => Promise<void>;
  onArchiveAll: (status: TaskStatus, ids: string[], archived: boolean) => void;
  archiving: TaskStatus | null;
  showArchived: boolean;
}) {
  const [dragging, setDragging] = useState<Task | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);

  const drop = (event: DragEvent<HTMLElement>, status: TaskStatus) => {
    event.preventDefault();
    setOver(null);
    setDragging(null);
    if (dragging && dragging.status !== status) onMove(dragging, status);
  };

  return (
    <div className="min-h-0 flex-1 overflow-x-auto">
      <div className="flex h-full min-w-max gap-3 p-4">
        {statuses.map((status) => (
          <BoardColumn
            archiving={archiving}
            members={members}
            dragging={dragging}
            key={status}
            labels={labels}
            onManageLabels={onManageLabels}
            onArchiveAll={onArchiveAll}
            onCreate={(title) => onCreate(status, title)}
            onDragEnd={() => {
              setDragging(null);
              setOver(null);
            }}
            onDragLeave={(event) => {
              const next = event.relatedTarget as Node | null;
              if (!next || !event.currentTarget.contains(next)) setOver(null);
            }}
            onDragOver={(event) => {
              if (!dragging) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setOver(status);
            }}
            onDragStart={setDragging}
            onDrop={(event) => drop(event, status)}
            onPatch={onPatch}
            over={over === status && dragging?.status !== status}
            showArchived={showArchived}
            status={status}
            tasks={grouped[status]}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * The overflow menu on a column's header: archive everything the column shows
 * (so active filters are respected), or put the archived ones back. Both are
 * bulk rather than per task, so cleaning up a Done column is one click.
 */
function ColumnMenu({
  label,
  status,
  tasks,
  showArchived,
  archiving,
  onArchiveAll,
}: {
  label: string;
  status: TaskStatus;
  tasks: Task[];
  showArchived: boolean;
  archiving: TaskStatus | null;
  onArchiveAll: (status: TaskStatus, ids: string[], archived: boolean) => void;
}) {
  const active = tasks.filter((task) => !task.archivedAt);
  const archived = tasks.filter((task) => task.archivedAt);
  const busy = archiving === status;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            aria-label={`${label} actions`}
            className="text-muted-foreground"
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <EllipsisIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem
          disabled={busy || !active.length}
          onClick={() => onArchiveAll(status, active.map((task) => task.id), true)}
        >
          <ArchiveIcon />
          Archive all{active.length > 0 ? ` (${active.length})` : ""}
        </DropdownMenuItem>
        {showArchived && archived.length > 0 && (
          <DropdownMenuItem
            disabled={busy}
            onClick={() => onArchiveAll(status, archived.map((task) => task.id), false)}
          >
            <Undo2Icon />
            Restore all ({archived.length})
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function BoardColumn({
  status,
  tasks,
  members,
  labels,
  onManageLabels,
  dragging,
  over,
  onCreate,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  onPatch,
  onArchiveAll,
  archiving,
  showArchived,
}: {
  status: TaskStatus;
  tasks: Task[];
  members: Map<string, WorkspaceMember>;
  labels: TaskLabelsApi;
  onManageLabels: () => void;
  dragging: Task | null;
  over: boolean;
  onCreate: (title: string) => Promise<void>;
  onDragStart: (task: Task) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
  onPatch: (task: Task, patch: UpdateTaskRequest) => void;
  onArchiveAll: (status: TaskStatus, ids: string[], archived: boolean) => void;
  archiving: TaskStatus | null;
  showArchived: boolean;
}) {
  const [composing, setComposing] = useState(false);
  const meta = STATUS_META[status];

  return (
    <section
      aria-labelledby={`task-column-${status}`}
      className={cn(
        "flex h-full w-[19rem] shrink-0 flex-col rounded-xl bg-muted/25 ring-1 ring-transparent transition-colors",
        over && "bg-muted/50 ring-ring/50"
      )}
      onDragLeave={onDragLeave}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 pr-1.5 pl-3">
        <StatusIcon status={status} />
        <h2 className="font-medium text-[13px]" id={`task-column-${status}`}>
          {meta.label}
        </h2>
        <span className="text-muted-foreground text-xs tabular-nums">{tasks.length}</span>
        <div className="ml-auto flex items-center">
          <Button
            aria-label={`Add a task to ${meta.label}`}
            className="text-muted-foreground"
            onClick={() => setComposing(true)}
            size="icon-xs"
            title={`Add to ${meta.label}`}
            variant="ghost"
          >
            <PlusIcon />
          </Button>
          <ColumnMenu
            archiving={archiving}
            label={meta.label}
            onArchiveAll={onArchiveAll}
            showArchived={showArchived}
            status={status}
            tasks={tasks}
          />
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
        {composing && (
          <QuickAdd label={meta.label} onClose={() => setComposing(false)} onCreate={onCreate} />
        )}
        {tasks.map((task) => (
          <TaskCard
            assignee={task.assigneeId ? (members.get(task.assigneeId) ?? null) : null}
            dragging={dragging?.id === task.id}
            key={task.id}
            labels={labels}
            onDragEnd={onDragEnd}
            onDragStart={onDragStart}
            onManageLabels={onManageLabels}
            onPatch={onPatch}
            task={task}
          />
        ))}
        {tasks.length === 0 && !composing && (
          <button
            className={cn(
              "flex min-h-24 items-center justify-center rounded-lg border border-transparent border-dashed text-muted-foreground/70 text-xs transition-colors hover:border-border hover:text-muted-foreground",
              dragging && "border-border"
            )}
            onClick={() => setComposing(true)}
            type="button"
          >
            {dragging ? "Drop here" : "No tasks"}
          </button>
        )}
      </div>
    </section>
  );
}

function TaskList({
  statuses,
  grouped,
  members,
  currentUserId,
  labels,
  onManageLabels,
  filtering,
  onPatch,
  onArchiveAll,
  archiving,
  showArchived,
}: {
  statuses: TaskStatus[];
  grouped: Record<TaskStatus, Task[]>;
  members: WorkspaceMember[] | null;
  currentUserId: string;
  labels: TaskLabelsApi;
  onManageLabels: () => void;
  filtering: boolean;
  onPatch: (task: Task, patch: UpdateTaskRequest) => void;
  onArchiveAll: (status: TaskStatus, ids: string[], archived: boolean) => void;
  archiving: TaskStatus | null;
  showArchived: boolean;
}) {
  const workspace = useWorkspaceSlug();
  const groups = statuses.filter((s) => grouped[s].length > 0);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {groups.map((status) => (
        <section aria-labelledby={`task-group-${status}`} key={status}>
          <header className="sticky top-0 z-20 bg-background">
            <div className="flex h-9 items-center gap-2 border-b bg-muted/30 pr-2 pl-4">
              <StatusIcon status={status} />
              <h2 className="font-medium text-[13px]" id={`task-group-${status}`}>
                {STATUS_META[status].label}
              </h2>
              <span className="text-muted-foreground text-xs tabular-nums">
                {grouped[status].length}
              </span>
              <div className="ml-auto flex items-center">
                <Link
                  aria-label={`New ${STATUS_META[status].label} task`}
                  className={cn(
                    buttonVariants({ size: "icon-xs", variant: "ghost" }),
                    "text-muted-foreground"
                  )}
                  href={workspaceHref(workspace, `/tasks/new?status=${status}`)}
                  title={`New ${STATUS_META[status].label} task`}
                >
                  <PlusIcon />
                </Link>
                <ColumnMenu
                  archiving={archiving}
                  label={STATUS_META[status].label}
                  onArchiveAll={onArchiveAll}
                  showArchived={showArchived}
                  status={status}
                  tasks={grouped[status]}
                />
              </div>
            </div>
          </header>
          <ul>
            {grouped[status].map((task) => (
              <TaskRow
                currentUserId={currentUserId}
                key={task.id}
                members={members}
                labels={labels}
                onManageLabels={onManageLabels}
                onPatch={onPatch}
                task={task}
              />
            ))}
          </ul>
        </section>
      ))}
      {groups.length === 0 && (
        <p className="p-8 text-center text-muted-foreground text-sm">
          {filtering ? "No tasks match these filters." : "No open tasks."}
        </p>
      )}
    </div>
  );
}
