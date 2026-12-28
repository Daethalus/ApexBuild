import { PlusIcon } from "lucide-react";
import { type DragEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { useRouter } from "@/lib/navigation";
import type { OpenedFrom } from "@/lib/tasks/opened-from";
import { cn } from "@/lib/utils";
import { newTaskHref } from "@/lib/workspaces/links";
import type { TaskStatus, UpdateTaskRequest } from "@apex/protocol/tasks";

import { QuickAdd, TaskCard } from "./task-card";
import { type ArchiveAll, ColumnMenu } from "./task-column-menu";
import { type ListedTask, STATUS_META, StatusIcon } from "./task-meta";
import type { TaskOptions } from "./task-options";

/** The tasks in a column per status. Drag a card onto another column to move it. */
export function Board({
  statuses,
  grouped,
  options,
  newTask,
  onPatch,
  onCreate,
  onArchiveAll,
  archiving,
  showArchived,
}: {
  statuses: TaskStatus[];
  grouped: Record<TaskStatus, ListedTask[]>;
  options: TaskOptions;
  newTask: OpenedFrom;
  onPatch: (task: ListedTask, patch: UpdateTaskRequest) => void;
  /** Add a task right in its column; without it, "+" opens the form. */
  onCreate?: (status: TaskStatus, title: string) => Promise<void>;
  onArchiveAll: ArchiveAll;
  archiving: TaskStatus | null;
  showArchived: boolean;
}) {
  const [dragging, setDragging] = useState<ListedTask | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);

  const drop = (event: DragEvent<HTMLElement>, status: TaskStatus) => {
    event.preventDefault();
    setOver(null);
    setDragging(null);
    if (dragging && dragging.status !== status) onPatch(dragging, { status });
  };

  return (
    <div className="min-h-0 flex-1 overflow-x-auto">
      <div className="flex h-full min-w-max gap-3 p-4">
        {statuses.map((status) => (
          <BoardColumn
            archiving={archiving}
            dragging={dragging}
            key={status}
            newTask={newTask}
            onArchiveAll={onArchiveAll}
            onCreate={onCreate && ((title) => onCreate(status, title))}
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
            options={options}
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

function BoardColumn({
  status,
  tasks,
  options,
  newTask,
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
  tasks: ListedTask[];
  options: TaskOptions;
  newTask: OpenedFrom;
  dragging: ListedTask | null;
  over: boolean;
  onCreate?: (title: string) => Promise<void>;
  onDragStart: (task: ListedTask) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
  onPatch: (task: ListedTask, patch: UpdateTaskRequest) => void;
  onArchiveAll: ArchiveAll;
  archiving: TaskStatus | null;
  showArchived: boolean;
}) {
  const router = useRouter();
  const [composing, setComposing] = useState(false);
  const meta = STATUS_META[status];
  const add = () => {
    if (onCreate) setComposing(true);
    else router.push(newTaskHref(status), { state: newTask });
  };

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
            onClick={add}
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
        {composing && onCreate && (
          <QuickAdd label={meta.label} onClose={() => setComposing(false)} onCreate={onCreate} />
        )}
        {tasks.map((task) => (
          <TaskCard
            dragging={dragging?.id === task.id}
            key={task.id}
            onDragEnd={onDragEnd}
            onDragStart={onDragStart}
            onPatch={onPatch}
            options={options}
            task={task}
          />
        ))}
        {tasks.length === 0 && !composing && (
          <button
            className={cn(
              "flex min-h-24 items-center justify-center rounded-lg border border-transparent border-dashed text-muted-foreground/70 text-xs transition-colors hover:border-border hover:text-muted-foreground",
              dragging && "border-border"
            )}
            onClick={add}
            type="button"
          >
            {dragging ? "Drop here" : "No tasks"}
          </button>
        )}
      </div>
    </section>
  );
}
