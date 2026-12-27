import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  HourglassIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { createContext, type ReactNode, useContext } from "react";

import { cn } from "@/lib/utils";
import type { TaskSession, TaskSessionState } from "@apex/protocol/tasks";

/** How each state of a task's manager reads (docs/task-sessions.md). */
export const TASK_SESSION_META: Record<TaskSessionState, { label: string; active: boolean }> = {
  queued: { label: "Starting", active: true },
  running: { label: "Working", active: true },
  waiting: { label: "Waiting for subagents", active: true },
  completed: { label: "Finished its turn", active: false },
  cancelled: { label: "Stopped", active: false },
  failed: { label: "Failed", active: false },
  idle: { label: "Not started", active: false },
};

/** The icon the sidebar uses for the same state of a chat, so both read alike. */
export function TaskSessionIcon({
  state,
  className,
}: {
  state: TaskSessionState;
  className?: string;
}) {
  const base = cn("size-3.5 shrink-0", className);
  switch (state) {
    case "running":
      return <LoaderCircleIcon className={cn(base, "animate-spin text-sky-500")} />;
    case "queued":
      return <CircleDashedIcon className={cn(base, "text-muted-foreground")} />;
    case "waiting":
      return <HourglassIcon className={cn(base, "text-amber-600 dark:text-amber-400")} />;
    case "completed":
      return <CircleCheckIcon className={cn(base, "text-emerald-500")} />;
    case "cancelled":
      return <CircleSlashIcon className={cn(base, "text-muted-foreground")} />;
    case "failed":
      return <CircleXIcon className={cn(base, "text-destructive")} />;
    case "idle":
      return <CircleDashedIcon className={cn(base, "text-muted-foreground/60")} />;
  }
}

const TaskSessionsContext = createContext<Record<string, TaskSession>>({});

/** The board's task sessions, by task id, for the cards and rows under it. */
export function TaskSessionsProvider({
  sessions,
  children,
}: {
  sessions: Record<string, TaskSession>;
  children: ReactNode;
}) {
  return <TaskSessionsContext.Provider value={sessions}>{children}</TaskSessionsContext.Provider>;
}

/** The task's session on the board, if a manager was started on it. */
export function useTaskSession(taskId: string): TaskSession | undefined {
  return useContext(TaskSessionsContext)[taskId];
}

/** A card's or row's hint that a manager works on the task. Nothing for a task without one. */
export function TaskSessionHint({ taskId, className }: { taskId: string; className?: string }) {
  const session = useTaskSession(taskId);
  if (!session || session.state === "idle") return null;
  const meta = TASK_SESSION_META[session.state];
  return (
    <span
      aria-label={`Manager: ${meta.label}`}
      className={cn("inline-flex items-center", className)}
      role="img"
      title={`Manager: ${meta.label}${session.error ? ` (${session.error})` : ""}`}
    >
      <TaskSessionIcon state={session.state} />
    </span>
  );
}
