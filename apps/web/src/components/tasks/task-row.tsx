import { ArchiveIcon, EllipsisIcon, Undo2Icon } from "lucide-react";
import Link from "@/lib/link";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { taskHref } from "@/lib/workspaces/links";
import type { UpdateTaskRequest } from "@apex/protocol/tasks";

import { LabelsSubmenu, TaskLabelChips } from "./task-labels";
import { AssigneePicker, PriorityPicker, StatusPicker } from "./task-pickers";
import { fullDate, labelPatch, type ListedTask, shortDate, taskKey } from "./task-meta";
import type { TaskOptions } from "./task-options";
import { TaskSessionHint } from "./task-session-meta";
import { openedFromList, TaskWorkspace } from "./task-workspace";

/**
 * A list-view row. The row opens the task; its icons change priority, status
 * and assignee, and its menu changes its labels and archives it.
 */
export function TaskRow({
  task,
  options,
  onPatch,
}: {
  task: ListedTask;
  options: TaskOptions;
  onPatch: (task: ListedTask, patch: UpdateTaskRequest) => void;
}) {
  const labels = options.labels(task);
  const members = options.members(task);
  return (
    <li
      className={cn(
        "group/row relative flex h-10 items-center gap-1 border-b border-border/60 pr-3 pl-2.5 transition-colors hover:bg-muted/40 has-[a:focus-visible]:bg-muted/40",
        task.workspace && "h-13 lg:h-10"
      )}
    >
      <PriorityPicker
        onChange={(priority) => onPatch(task, { priority })}
        value={task.priority}
        variant="icon"
      />
      <span className="w-12 shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
        {taskKey(task)}
      </span>
      <StatusPicker onChange={(status) => onPatch(task, { status })} value={task.status} variant="icon" />
      {/* The workspace is below the title where there is little room, else a column behind the dates. */}
      <div className="flex min-w-0 flex-1 flex-col lg:contents">
        <Link
          className={cn(
            "min-w-0 truncate pl-1 text-[13px] outline-none after:absolute after:inset-0 lg:flex-1",
            task.status === "cancelled" && "text-muted-foreground line-through decoration-muted-foreground/60",
            task.archivedAt && "text-muted-foreground"
          )}
          href={taskHref(task.id)}
          state={openedFromList(task)}
        >
          {task.title}
        </Link>
        <TaskWorkspace className="pl-1 lg:order-1 lg:w-40 lg:shrink-0" task={task} />
      </div>
      <TaskLabelChips
        byId={options.labelsById}
        className="hidden max-w-[40%] shrink-0 justify-end overflow-hidden px-1 md:flex"
        labelIds={task.labelIds}
        max={3}
      />
      {task.archivedAt && (
        <span
          className="flex shrink-0 items-center px-1 text-muted-foreground"
          title={`Archived ${fullDate(task.archivedAt)}`}
        >
          <ArchiveIcon className="size-3" />
        </span>
      )}
      <TaskSessionHint className="relative z-10 px-1" taskId={task.id} />
      <time
        className="hidden shrink-0 px-2 text-muted-foreground text-xs sm:block"
        dateTime={task.createdAt}
        title={`Created ${fullDate(task.createdAt)}`}
      >
        {shortDate(task.createdAt)}
      </time>
      <span className="flex shrink-0 items-center gap-1 lg:order-2">
        <AssigneePicker
          currentUser={options.currentUser}
          members={members.list}
          membersError={members.failed}
          onChange={(assigneeId) => onPatch(task, { assigneeId })}
          onOpen={members.onOpen}
          value={task.assigneeId}
          variant="icon"
        />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                aria-label={`Actions for ${taskKey(task)}`}
                className={cn(
                  "relative z-10 text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 data-[popup-open]:opacity-100 focus-visible:opacity-100",
                  task.archivedAt && "opacity-100"
                )}
                size="icon-xs"
                variant="ghost"
              />
            }
          >
            <EllipsisIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40">
            <LabelsSubmenu
              labels={labels.list}
              labelsError={labels.failed}
              onManage={options.onManageLabels}
              onOpen={labels.onOpen}
              onToggle={(labelId, on) => onPatch(task, labelPatch(labelId, on))}
              value={task.labelIds}
            />
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onPatch(task, { archived: !task.archivedAt })}>
              {task.archivedAt ? <Undo2Icon /> : <ArchiveIcon />}
              {task.archivedAt ? "Restore" : "Archive"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </li>
  );
}
