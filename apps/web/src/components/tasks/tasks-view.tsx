import {
  ArchiveIcon,
  ListIcon,
  ListTodoIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  SquareKanbanIcon,
  TagIcon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { type ReactNode, useMemo, useRef, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { OpenedFrom } from "@/lib/tasks/opened-from";
import { usePreference } from "@/lib/use-preference";
import { cn } from "@/lib/utils";
import { newTaskHref, taskHref } from "@/lib/workspaces/links";
import type { TaskStatus, UpdateTaskRequest } from "@apex/protocol/tasks";

import { PageHeader } from "../page-header";
import { useHotkey } from "./hooks";
import { Board } from "./task-board";
import type { ArchiveAll } from "./task-column-menu";
import { FilterMenu, type FilterOptions, withoutGone } from "./task-filter-menu";
import { TaskList } from "./task-list";
import {
  EMPTY_FILTERS,
  filterCount,
  type ListedTask,
  matchesFilters,
  ORDER_LABELS,
  sortTasks,
  STATUS_ORDER,
  type TaskFilters,
  type TaskOrder,
} from "./task-meta";
import type { TaskOptions } from "./task-options";
import { TaskSessionsProvider } from "./task-session-meta";
import { openedFromList } from "./task-workspace";
import { TOGGLE, type TaskList as TaskListState } from "./use-task-list";

const VIEWS = ["board", "list"] as const;
const ORDERS = ["priority", "updated", "created"] as const satisfies readonly TaskOrder[];

/**
 * Tasks as a board or a list, with search, filters and order: a workspace's
 * (`TasksScreen`) or the user's own of every workspace (`MyTasksScreen`).
 */
export function TasksView({
  list,
  tasks,
  options,
  filterOptions,
  newTask,
  onPatch,
  onCreate,
  onArchiveAll,
  empty,
  children,
}: {
  list: TaskListState;
  /** The list's tasks that belong here; `null` until they load. */
  tasks: ListedTask[] | null;
  options: TaskOptions;
  /** What the filter menu offers while these filters are set. */
  filterOptions: (filters: TaskFilters) => FilterOptions;
  /** What the new-task form is told about where it was opened from. */
  newTask: OpenedFrom;
  onPatch: (task: ListedTask, patch: UpdateTaskRequest) => void;
  /** Add a task right in its column; without it, "+" opens the form. */
  onCreate?: (status: TaskStatus, title: string) => Promise<void>;
  onArchiveAll: ArchiveAll;
  /** Shown when there are no tasks at all. */
  empty: ReactNode;
  children?: ReactNode;
}) {
  const router = useRouter();
  const { sessions, loadError, error, setError, notice, setNotice, archiving, reload } = list;
  const { showArchived, setShowArchived } = list;
  const [view, setView] = usePreference("apex.tasks.view", "board", VIEWS);
  const [order, setOrder] = usePreference("apex.tasks.order", "priority", ORDERS);
  const [cancelled, setCancelled] = usePreference("apex.tasks.cancelled", "hide", TOGGLE);
  const [filters, setFilters] = useState<TaskFilters>(EMPTY_FILTERS);
  const searchRef = useRef<HTMLInputElement>(null);
  const choices = useMemo(() => filterOptions(filters), [filterOptions, filters]);
  const activeFilters = useMemo(() => withoutGone(filters, choices), [filters, choices]);

  useHotkey("c", (event) => {
    event.preventDefault();
    router.push(newTaskHref(), { state: newTask });
  });
  useHotkey("/", (event) => {
    event.preventDefault();
    searchRef.current?.focus();
  });

  const statuses = STATUS_ORDER.filter((s) => s !== "cancelled" || cancelled === "show");

  const grouped = useMemo(() => {
    const byStatus = Object.fromEntries(STATUS_ORDER.map((s) => [s, [] as ListedTask[]])) as Record<
      TaskStatus,
      ListedTask[]
    >;
    for (const task of sortTasks(tasks ?? [], order)) {
      // The server leaves archived tasks out unless they are shown; a task
      // archived from the board goes without a reload.
      if (!showArchived && task.archivedAt) continue;
      if (matchesFilters(task, activeFilters)) byStatus[task.status].push(task);
    }
    return byStatus;
  }, [tasks, order, activeFilters, showArchived]);

  const shown = statuses.reduce((n, s) => n + grouped[s].length, 0);
  const filtering = activeFilters.query.trim() !== "" || filterCount(activeFilters) > 0;

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="Tasks">
        <Link className={buttonVariants({ size: "sm" })} href={newTaskHref()} state={newTask}>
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
            currentUserId={options.currentUser.id}
            filters={activeFilters}
            options={choices}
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
            {options.onManageLabels && (
              <Button
                onClick={options.onManageLabels}
                size="sm"
                title="Create, rename and delete labels"
                variant="outline"
              >
                <TagIcon />
                Labels
              </Button>
            )}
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
                  checked={showArchived}
                  onCheckedChange={setShowArchived}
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
          {notice.task ? (
            <UserRoundIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <ArchiveIcon className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1">{notice.text}</span>
          {notice.task && (
            <Link
              className={buttonVariants({ size: "xs", variant: "outline" })}
              href={taskHref(notice.task.id)}
              state={openedFromList(notice.task)}
            >
              Open task
            </Link>
          )}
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
        empty
      ) : (
        <TaskSessionsProvider sessions={sessions}>
          {view === "board" ? (
            <Board
              archiving={archiving}
              grouped={grouped}
              newTask={newTask}
              onArchiveAll={onArchiveAll}
              onCreate={onCreate}
              onPatch={onPatch}
              options={options}
              showArchived={showArchived}
              statuses={statuses}
            />
          ) : (
            <TaskList
              archiving={archiving}
              filtering={filtering}
              grouped={grouped}
              newTask={newTask}
              onArchiveAll={onArchiveAll}
              onPatch={onPatch}
              options={options}
              showArchived={showArchived}
              statuses={statuses}
            />
          )}
        </TaskSessionsProvider>
      )}

      {children}
    </main>
  );
}

/** What a page of tasks says when it has none. */
export function NoTasks({
  title,
  text,
  onShowArchived,
  children,
}: {
  title: string;
  text: string;
  /** Offer to look among the archived tasks. */
  onShowArchived?: (() => void) | null;
  /** What to do about it. */
  children: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
      <div className="flex size-12 items-center justify-center rounded-xl border bg-muted/40">
        <ListTodoIcon className="size-5 text-muted-foreground" />
      </div>
      <div className="space-y-1">
        <h2 className="font-medium">{title}</h2>
        <p className="max-w-sm text-muted-foreground text-sm">{text}</p>
      </div>
      {children}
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

/** Opens the new-task form, by click or by its key. */
export function CreateTaskLink({ newTask }: { newTask: OpenedFrom }) {
  return (
    <>
      <Link className={buttonVariants({ size: "sm" })} href={newTaskHref()} state={newTask}>
        <PlusIcon />
        Create a task
      </Link>
      <p className="text-muted-foreground text-xs">
        or press{" "}
        <kbd className="rounded border px-1 font-mono text-[10px] leading-4">C</kbd>
      </p>
    </>
  );
}
