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
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { WorkspaceMember } from "@/lib/workspaces/types";
import type { Task, UpdateTaskRequest } from "@apex/protocol/tasks";

import type { TaskLabelsApi } from "./hooks";
import { LabelsSubmenu, TaskLabelChips } from "./task-labels";
import { AssigneePicker, PriorityPicker, StatusPicker } from "./task-pickers";
import { fullDate, labelPatch, shortDate, taskKey } from "./task-meta";
import { TaskSessionHint } from "./task-session-meta";

/**
 * A list-view row. The row opens the task; its icons change priority, status
 * and assignee, and its menu changes its labels and archives it.
 */
export function TaskRow({
  task,
  members,
  currentUserId,
  labels,
  onPatch,
  onManageLabels,
}: {
  task: Task;
  /** The workspace's members, the possible assignees; `null` while loading. */
  members: WorkspaceMember[] | null;
  currentUserId: string;
  labels: TaskLabelsApi;
  onPatch: (task: Task, patch: UpdateTaskRequest) => void;
  onManageLabels: () => void;
}) {
  const workspace = useWorkspaceSlug();
  return (
    <li className="group/row relative flex h-10 items-center gap-1 border-b border-border/60 pr-3 pl-2.5 transition-colors hover:bg-muted/40 has-[a:focus-visible]:bg-muted/40">
      <PriorityPicker
        onChange={(priority) => onPatch(task, { priority })}
        value={task.priority}
        variant="icon"
      />
      <span className="w-12 shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
        {taskKey(task)}
      </span>
      <StatusPicker onChange={(status) => onPatch(task, { status })} value={task.status} variant="icon" />
      <Link
        className={cn(
          "min-w-0 flex-1 truncate pl-1 text-[13px] outline-none after:absolute after:inset-0",
          task.status === "cancelled" && "text-muted-foreground line-through decoration-muted-foreground/60",
          task.archivedAt && "text-muted-foreground"
        )}
        href={workspaceHref(workspace, `/tasks/${task.id}`)}
      >
        {task.title}
      </Link>
      <TaskLabelChips
        byId={labels.byId}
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
      <AssigneePicker
        currentUserId={currentUserId}
        members={members}
        onChange={(assigneeId) => onPatch(task, { assigneeId })}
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
            labels={labels}
            onManage={onManageLabels}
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
    </li>
  );
}
