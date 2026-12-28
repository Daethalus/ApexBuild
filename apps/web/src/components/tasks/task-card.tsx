import { AlignLeftIcon, ArchiveIcon, EllipsisIcon, Undo2Icon } from "lucide-react";
import Link from "@/lib/link";
import { type DragEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { taskHref } from "@/lib/workspaces/links";
import { TASK_LIMITS, type UpdateTaskRequest } from "@apex/protocol/tasks";

import { LabelsSubmenu, TaskLabelChips } from "./task-labels";
import {
  fullDate,
  MemberAvatar,
  labelPatch,
  type ListedTask,
  messageOf,
  PRIORITY_META,
  PriorityIcon,
  StatusIcon,
  taskKey,
  timeAgo,
} from "./task-meta";
import type { TaskOptions } from "./task-options";
import { memberRef } from "./task-pickers";
import { TaskSessionHint } from "./task-session-meta";
import { openedFromList, TaskWorkspace } from "./task-workspace";

/**
 * A board card. Opens the task's page; drag it onto another column to move it.
 * Its menu changes its labels and archives it (or puts it back); the whole
 * card is a link, so the menu button sits above that link's hit area.
 */
export function TaskCard({
  task,
  options,
  dragging,
  onDragStart,
  onDragEnd,
  onPatch,
}: {
  task: ListedTask;
  options: TaskOptions;
  dragging: boolean;
  onDragStart: (task: ListedTask) => void;
  onDragEnd: () => void;
  onPatch: (task: ListedTask, patch: UpdateTaskRequest) => void;
}) {
  const labels = options.labels(task);
  /** `undefined` when unassigned or unknown. */
  const assignee = options.members(task).list?.find((member) => member.userId === task.assigneeId);
  return (
    <div
      className={cn(
        "group/card relative rounded-lg border bg-card px-3 pt-2.5 pb-2 shadow-xs transition-[border-color,box-shadow,opacity]",
        "hover:border-foreground/20 hover:shadow-md",
        dragging && "opacity-40",
        task.archivedAt && "border-dashed bg-muted/30"
      )}
      draggable
      onDragEnd={onDragEnd}
      onDragStart={(event: DragEvent<HTMLDivElement>) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", task.id);
        onDragStart(task);
      }}
    >
      {/* The whole card opens the task; the menu button below sits above this. */}
      <Link
        aria-label={`Open ${taskKey(task)}: ${task.title}`}
        className="absolute inset-0 z-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        draggable={false}
        href={taskHref(task.id)}
        state={openedFromList(task)}
      />
      <div className="flex h-5 items-center gap-2">
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
          {taskKey(task)}
        </span>
        {task.archivedAt && (
          <span
            className="inline-flex h-4 shrink-0 items-center gap-0.5 rounded border border-dashed px-1 text-[10px] text-muted-foreground"
            title={`Archived ${fullDate(task.archivedAt)}`}
          >
            <ArchiveIcon className="size-2.5" />
            Archived
          </span>
        )}
        <span className="ml-auto flex min-w-0 items-center gap-1.5">
          <TaskSessionHint taskId={task.id} />
          {task.workspace ? (
            // A list of several workspaces is of the user's own tasks: whose they are says nothing.
            <TaskWorkspace task={task} />
          ) : task.assigneeId && (
            <span title={`Assigned to ${assignee?.name ?? "a former member"}`}>
              <MemberAvatar
                member={assignee ? memberRef(assignee) : { id: task.assigneeId, name: "?" }}
              />
            </span>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  aria-label={`Actions for ${taskKey(task)}`}
                  className={cn(
                    "relative z-10 -mr-1 text-muted-foreground opacity-0 transition-opacity group-hover/card:opacity-100 data-[popup-open]:opacity-100 focus-visible:opacity-100",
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
      </div>
      <div className="mt-1 flex items-start gap-2">
        <StatusIcon className="mt-[3px]" status={task.status} />
        <p
          className={cn(
            "line-clamp-3 min-w-0 break-words font-medium text-[13px] leading-5",
            task.status === "cancelled" && "text-muted-foreground line-through decoration-muted-foreground/60",
            task.status === "done" && "text-foreground/80",
            task.archivedAt && "text-muted-foreground"
          )}
        >
          {task.title}
        </p>
      </div>
      <TaskLabelChips
        byId={options.labelsById}
        className="mt-2 flex-wrap"
        labelIds={task.labelIds}
        max={4}
      />
      <div className="mt-2.5 flex items-center gap-1.5">
        <span
          className="inline-flex h-5 items-center gap-1 rounded border px-1 text-[11px] text-muted-foreground"
          title={`Priority: ${PRIORITY_META[task.priority].label}`}
        >
          <PriorityIcon className="size-3" priority={task.priority} />
          {task.priority !== "none" && PRIORITY_META[task.priority].short}
        </span>
        {task.description && (
          <span className="inline-flex h-5 items-center px-0.5 text-muted-foreground" title="Has a description">
            <AlignLeftIcon className="size-3" />
          </span>
        )}
        <time
          className="ml-auto text-[11px] text-muted-foreground"
          dateTime={task.updatedAt}
          title={`Updated ${fullDate(task.updatedAt)}`}
        >
          {timeAgo(task.updatedAt)}
        </time>
      </div>
    </div>
  );
}

/** Inline "add a task" composer at the top of a board column. Stays open for the next one. */
export function QuickAdd({
  label,
  onCreate,
  onClose,
}: {
  /** The column's name, for the placeholder. */
  label: string;
  onCreate: (title: string) => Promise<void>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const value = title.trim();
    if (!value || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onCreate(value);
      setTitle("");
    } catch (err) {
      setError(messageOf(err, "Could not create the task."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-lg border border-ring/60 bg-card p-2 shadow-md ring-2 ring-ring/20">
      <Textarea
        aria-label={`New task title (${label})`}
        autoFocus
        className="min-h-10 resize-none border-0 bg-transparent px-1 py-0.5 text-[13px] shadow-none focus-visible:ring-0 dark:bg-transparent"
        maxLength={TASK_LIMITS.title}
        onBlur={() => {
          if (!title.trim() && !saving) onClose();
        }}
        onChange={(e) => setTitle(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
        placeholder={`Add to ${label}…`}
        rows={2}
        value={title}
      />
      {error && <p className="px-1 pb-1 text-destructive text-xs">{error}</p>}
      <div className="flex items-center gap-2 pt-1">
        <span className="px-1 text-[11px] text-muted-foreground">
          <kbd className="font-mono">Enter</kbd> to add · <kbd className="font-mono">Esc</kbd> to close
        </span>
        <Button
          className="ml-auto"
          disabled={saving || !title.trim()}
          onClick={() => void submit()}
          // Keep focus in the textarea, so the composer doesn't close on blur.
          onMouseDown={(e) => e.preventDefault()}
          size="xs"
        >
          {saving && <Spinner className="size-3" />}
          Add
        </Button>
      </div>
    </div>
  );
}
