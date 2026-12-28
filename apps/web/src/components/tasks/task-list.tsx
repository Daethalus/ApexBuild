import { PlusIcon } from "lucide-react";

import { buttonVariants } from "@/components/ui/button";
import Link from "@/lib/link";
import type { OpenedFrom } from "@/lib/tasks/opened-from";
import { cn } from "@/lib/utils";
import { newTaskHref } from "@/lib/workspaces/links";
import type { TaskStatus, UpdateTaskRequest } from "@apex/protocol/tasks";

import { type ArchiveAll, ColumnMenu } from "./task-column-menu";
import { type ListedTask, STATUS_META, StatusIcon } from "./task-meta";
import type { TaskOptions } from "./task-options";
import { TaskRow } from "./task-row";

/** The tasks as rows, under their statuses. */
export function TaskList({
  statuses,
  grouped,
  options,
  newTask,
  filtering,
  onPatch,
  onArchiveAll,
  archiving,
  showArchived,
}: {
  statuses: TaskStatus[];
  grouped: Record<TaskStatus, ListedTask[]>;
  options: TaskOptions;
  newTask: OpenedFrom;
  filtering: boolean;
  onPatch: (task: ListedTask, patch: UpdateTaskRequest) => void;
  onArchiveAll: ArchiveAll;
  archiving: TaskStatus | null;
  showArchived: boolean;
}) {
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
                  href={newTaskHref(status)}
                  state={newTask}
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
                key={task.id}
                onPatch={onPatch}
                options={options}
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
