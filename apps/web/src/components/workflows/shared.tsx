// Shared presentation for workflows and their runs: status badges and dates.
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CirclePauseIcon,
  CircleSlashIcon,
  CircleXIcon,
  ClockIcon,
  ListChecksIcon,
  LoaderCircleIcon,
  MessagesSquareIcon,
  TriangleAlertIcon,
  WebhookIcon,
  ZapIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type {
  WorkflowNodeRunStatus,
  WorkflowRunStatus,
  WorkflowRunTrigger,
} from "@apex/protocol/workflows";

type StatusMeta = {
  label: string;
  icon: ReactNode;
  /** Pill colors for a run. */
  className: string;
};

export const RUN_STATUS_META: Record<WorkflowRunStatus, StatusMeta> = {
  running: {
    label: "Running",
    icon: <LoaderCircleIcon className="animate-spin" />,
    className: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  },
  completed: {
    label: "Completed",
    icon: <CircleCheckIcon />,
    className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  failed: {
    label: "Failed",
    icon: <CircleXIcon />,
    className: "bg-destructive/10 text-destructive",
  },
  cancelled: {
    label: "Cancelled",
    icon: <CircleSlashIcon />,
    className: "bg-muted text-muted-foreground",
  },
};

/** How a run's trigger reads in lists and on the run screen. */
export const RUN_TRIGGER_META: Record<
  WorkflowRunTrigger,
  { label: string; icon: ReactNode }
> = {
  manual: { label: "Manual", icon: <ZapIcon /> },
  schedule: { label: "Scheduled", icon: <ClockIcon /> },
  webhook: { label: "Webhook", icon: <WebhookIcon /> },
  task_event: { label: "Task event", icon: <ListChecksIcon /> },
  session_event: { label: "Session event", icon: <MessagesSquareIcon /> },
};

/** The trigger that started a run, as a small muted pill. */
export function RunTriggerBadge({ trigger }: { trigger: WorkflowRunTrigger }) {
  const meta = RUN_TRIGGER_META[trigger];
  return (
    <span
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-muted px-2 font-medium text-[11px] text-muted-foreground [&>svg]:size-3"
      title={`Started by: ${meta.label.toLowerCase()}`}
    >
      {meta.icon}
      {meta.label}
    </span>
  );
}

export const NODE_STATUS_META: Record<
  WorkflowNodeRunStatus,
  { label: string; icon: ReactNode; className: string }
> = {
  pending: {
    label: "Waiting",
    icon: <CircleDashedIcon />,
    className: "text-muted-foreground",
  },
  running: {
    label: "Running",
    icon: <LoaderCircleIcon className="animate-spin" />,
    className: "text-sky-600 dark:text-sky-400",
  },
  completed: {
    label: "Completed",
    icon: <CircleCheckIcon />,
    className: "text-emerald-600 dark:text-emerald-400",
  },
  failed: {
    label: "Failed",
    icon: <CircleXIcon />,
    className: "text-destructive",
  },
  cancelled: {
    label: "Cancelled",
    icon: <CircleSlashIcon />,
    className: "text-muted-foreground",
  },
};

export function RunStatusBadge({
  status,
  className,
}: {
  status: WorkflowRunStatus;
  className?: string;
}) {
  const meta = RUN_STATUS_META[status];
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 font-medium text-[11px] [&>svg]:size-3",
        meta.className,
        className
      )}
    >
      {meta.icon}
      {meta.label}
    </span>
  );
}

/**
 * The current time, updated every `intervalMs`. `null` until mounted: reading
 * the clock while rendering would make the prerendered page depend on it.
 */
export function useNow(intervalMs = 1_000) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, intervalMs);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}

export const fullDate = (iso: string) => new Date(iso).toLocaleString();

/** "just now", "5m ago", "3h ago", then the date. */
export function timeAgo(iso: string) {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

/** "in 30s", "in 5m", "in 3h", then the date. */
export function timeUntil(iso: string) {
  const seconds = Math.round((Date.parse(iso) - Date.now()) / 1000);
  if (seconds <= 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `in ${days}d`;
  return new Date(iso).toLocaleDateString();
}

/** "42s", "3m 07s", "1h 12m". */
export function formatDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** "14:03:27", the local clock time of a log line. */
export const clockTime = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour12: false });

export function messageOf(err: unknown, fallback: string) {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** A muted note that the workflow is turned off, in lists and panels. */
export function PausedBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-amber-500/10 px-2 font-medium text-[11px] text-amber-700 dark:text-amber-400 [&>svg]:size-3",
        className
      )}
      title="Turned off: its schedule, webhook, task and session triggers start no runs"
    >
      <CirclePauseIcon />
      Paused
    </span>
  );
}

/**
 * The confirmation behind every workflow delete, shared by the list and the
 * editor. The workflow is removed with its whole run history; runs still
 * going are cancelled first.
 */
export function DeleteWorkflowDialog({
  name,
  busy,
  onDelete,
}: {
  name: string;
  busy: boolean;
  onDelete: () => void;
}) {
  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <TriangleAlertIcon className="size-4 text-destructive" />
          Delete “{name}”?
        </DialogTitle>
        <DialogDescription>
          Runs still going are cancelled first, then the workflow is deleted with every run,
          node and log it ever recorded. This can’t be undone.
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <DialogClose render={<Button disabled={busy} variant="outline" />}>Cancel</DialogClose>
        <Button disabled={busy} onClick={onDelete} variant="destructive">
          {busy ? "Deleting…" : "Delete workflow"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
