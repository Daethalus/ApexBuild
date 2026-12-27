// Shared presentation for tasks: status and priority metadata and icons,
// agent avatars, sorting, filtering and date formatting. Labels have their
// own module (`task-labels.tsx`).
import type { AgentDefinition } from "@apex/protocol/agents";
import type { WorkspaceRef } from "@apex/protocol/sessions";
import {
  TASK_PRIORITIES,
  type Task,
  type TaskPriority,
  type TaskStatus,
  type UpdateTaskRequest,
} from "@apex/protocol/tasks";

import { cn } from "@/lib/utils";

import { agentCompany } from "../agents/model-icon";

export const STATUS_META: Record<
  TaskStatus,
  { label: string; hint: string; color: string }
> = {
  backlog: { label: "Backlog", hint: "Not planned yet", color: "text-muted-foreground" },
  todo: { label: "Todo", hint: "Planned, not started", color: "text-zinc-300" },
  in_progress: { label: "In progress", hint: "Being worked on", color: "text-amber-400" },
  in_review: { label: "In review", hint: "Waiting for review", color: "text-violet-400" },
  done: { label: "Done", hint: "Finished", color: "text-emerald-400" },
  cancelled: { label: "Cancelled", hint: "Won't be done", color: "text-muted-foreground" },
};

/** Statuses in workflow order. */
export const STATUS_ORDER: TaskStatus[] = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "cancelled",
];

/** Statuses that close a task. */
export const isClosed = (status: TaskStatus) => status === "done" || status === "cancelled";

export const PRIORITY_META: Record<TaskPriority, { label: string; short: string }> = {
  urgent: { label: "Urgent", short: "Urgent" },
  high: { label: "High", short: "High" },
  medium: { label: "Medium", short: "Medium" },
  low: { label: "Low", short: "Low" },
  none: { label: "No priority", short: "None" },
};

/** Most to least pressing, then unprioritized. */
export const PRIORITY_ORDER: TaskPriority[] = [...TASK_PRIORITIES];

/** A task in a list: with its workspace where the list is of several. */
export type ListedTask = Task & { workspace?: WorkspaceRef };

/** The task's key, as shown in the UI. */
export const taskKey = (task: Pick<Task, "number">) => `#${task.number}`;

/**
 * A task with a change applied before the server answers, so the board and the
 * task page show an edit right away. `archived` is sent as a boolean but shown
 * as `archivedAt`; label edits are applied to `labelIds` as the server does.
 */
export const withTaskPatch = <T extends Task>(task: T, patch: UpdateTaskRequest): T => {
  const { archived, labelIds, addLabelIds, removeLabelIds, ...rest } = patch;
  let labels = labelIds ?? task.labelIds;
  if (addLabelIds) labels = [...labels, ...addLabelIds.filter((id) => !labels.includes(id))];
  if (removeLabelIds) labels = labels.filter((id) => !removeLabelIds.includes(id));
  return {
    ...task,
    ...rest,
    labelIds: labels,
    ...(archived !== undefined && {
      archivedAt: archived ? new Date().toISOString() : null,
    }),
    updatedAt: new Date().toISOString(),
  } as T;
};

/** The change that puts a label on a task (`on`) or takes it off. */
export const labelPatch = (labelId: string, on: boolean): UpdateTaskRequest =>
  on ? { addLabelIds: [labelId] } : { removeLabelIds: [labelId] };

const PIE_CIRCUMFERENCE = 2 * Math.PI * 2;

/** Linear-style status glyph: an empty, part-filled or checked circle. */
export function StatusIcon({ status, className }: { status: TaskStatus; className?: string }) {
  const fill = status === "in_progress" ? 0.5 : status === "in_review" ? 0.75 : 0;
  return (
    <svg
      aria-hidden
      className={cn("size-3.5 shrink-0", STATUS_META[status].color, className)}
      fill="none"
      viewBox="0 0 14 14"
    >
      {status === "done" || status === "cancelled" ? (
        <>
          <circle cx="7" cy="7" fill="currentColor" r="6.5" />
          <path
            d={status === "done" ? "M4.4 7.3 6.2 9.1 9.7 5.3" : "M5 5l4 4M9 5 5 9"}
            stroke="var(--background)"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.6"
          />
        </>
      ) : (
        <>
          <circle
            cx="7"
            cy="7"
            r="5.75"
            stroke="currentColor"
            strokeDasharray={status === "backlog" ? "1.9 1.7" : undefined}
            strokeWidth="1.5"
          />
          {fill > 0 && (
            <circle
              cx="7"
              cy="7"
              r="2"
              stroke="currentColor"
              strokeDasharray={`${fill * PIE_CIRCUMFERENCE} ${PIE_CIRCUMFERENCE}`}
              strokeWidth="4"
              transform="rotate(-90 7 7)"
            />
          )}
        </>
      )}
    </svg>
  );
}

/** Linear-style priority glyph: signal bars, a dashed line for none, `!` for urgent. */
export function PriorityIcon({ priority, className }: { priority: TaskPriority; className?: string }) {
  if (priority === "urgent") {
    return (
      <svg aria-hidden className={cn("size-3.5 shrink-0 text-orange-500", className)} viewBox="0 0 16 16">
        <rect fill="currentColor" height="14" rx="3.5" width="14" x="1" y="1" />
        <path d="M8 4.25v4.5" stroke="var(--background)" strokeLinecap="round" strokeWidth="1.8" />
        <circle cx="8" cy="11.6" fill="var(--background)" r="1.1" />
      </svg>
    );
  }
  if (priority === "none") {
    return (
      <svg aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground", className)} viewBox="0 0 16 16">
        {[1.5, 6.5, 11.5].map((x) => (
          <rect fill="currentColor" height="1.5" key={x} rx="0.75" width="3" x={x} y="7.25" />
        ))}
      </svg>
    );
  }
  const filled = priority === "high" ? 3 : priority === "medium" ? 2 : 1;
  return (
    <svg aria-hidden className={cn("size-3.5 shrink-0 text-foreground/80", className)} viewBox="0 0 16 16">
      {[
        { x: 1.5, y: 9, h: 5 },
        { x: 6.5, y: 5.5, h: 8.5 },
        { x: 11.5, y: 2, h: 12 },
      ].map((bar, i) => (
        <rect
          fill="currentColor"
          fillOpacity={i < filled ? 1 : 0.25}
          height={bar.h}
          key={bar.x}
          rx="1"
          width="3"
          x={bar.x}
          y={bar.y}
        />
      ))}
    </svg>
  );
}

const AVATAR_COLORS = [
  "bg-rose-500/20 text-rose-300",
  "bg-orange-500/20 text-orange-300",
  "bg-amber-500/20 text-amber-300",
  "bg-emerald-500/20 text-emerald-300",
  "bg-teal-500/20 text-teal-300",
  "bg-sky-500/20 text-sky-300",
  "bg-indigo-500/20 text-indigo-300",
  "bg-fuchsia-500/20 text-fuchsia-300",
];

function hash(value: string) {
  let h = 0;
  for (let i = 0; i < value.length; i++) h = (h * 31 + value.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function initials(name: string) {
  const words = name.split(/[\s_-]+/).filter(Boolean);
  if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0] ?? "?").slice(0, 2).toUpperCase();
}

type AvatarAgent = Pick<AgentDefinition, "id" | "name"> & {
  runtimes?: AgentDefinition["runtimes"];
};

/**
 * A round avatar with the logo of the company behind the agent's primary
 * model; its initials when no company is known. Dashed and empty when
 * unassigned.
 */
export function AgentAvatar({
  agent,
  size = "sm",
  className,
}: {
  agent: AvatarAgent | null;
  size?: "xs" | "sm" | "md";
  className?: string;
}) {
  const sizes = {
    xs: "size-4 text-[8px]",
    sm: "size-5 text-[9px]",
    md: "size-6 text-[10px]",
  }[size];
  const logos = {
    xs: "size-3",
    sm: "size-3.5",
    md: "size-4",
  }[size];
  if (!agent) {
    return (
      <span
        aria-hidden
        className={cn(
          "inline-block shrink-0 rounded-full border border-muted-foreground/50 border-dashed",
          sizes,
          className
        )}
      />
    );
  }
  const company = agentCompany(agent);
  if (company) {
    return (
      <span
        aria-hidden
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-full",
          company.tint,
          sizes,
          className
        )}
      >
        <company.Logo className={cn(company.color, logos)} />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold tracking-tight",
        AVATAR_COLORS[hash(agent.id) % AVATAR_COLORS.length],
        sizes,
        className
      )}
    >
      {initials(agent.name)}
    </span>
  );
}

/** A task's assignee as avatars show it: a workspace member. */
export type AvatarMember = { id: string; name: string; avatarUrl?: string | null };

/**
 * A round avatar of a workspace member: their picture, else their initials.
 * Dashed and empty when unassigned.
 */
export function MemberAvatar({
  member,
  size = "sm",
  className,
}: {
  member: AvatarMember | null;
  size?: "xs" | "sm" | "md";
  className?: string;
}) {
  const sizes = {
    xs: "size-4 text-[8px]",
    sm: "size-5 text-[9px]",
    md: "size-6 text-[10px]",
  }[size];
  if (!member) return <AgentAvatar agent={null} className={className} size={size} />;
  if (member.avatarUrl) {
    return (
      <img
        alt=""
        aria-hidden
        className={cn("inline-block shrink-0 rounded-full object-cover", sizes, className)}
        referrerPolicy="no-referrer"
        src={member.avatarUrl}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold tracking-tight",
        AVATAR_COLORS[hash(member.id) % AVATAR_COLORS.length],
        sizes,
        className
      )}
    >
      {initials(member.name)}
    </span>
  );
}

export type TaskOrder = "priority" | "updated" | "created";

export const ORDER_LABELS: Record<TaskOrder, string> = {
  priority: "Priority",
  updated: "Last updated",
  created: "Newest",
};

const priorityRank = (priority: TaskPriority) => PRIORITY_ORDER.indexOf(priority);

export function sortTasks<T extends Task>(tasks: T[], order: TaskOrder): T[] {
  const byUpdated = (a: Task, b: Task) => b.updatedAt.localeCompare(a.updatedAt);
  return [...tasks].sort((a, b) => {
    // Numbers only tell the order within one workspace.
    if (order === "created") return b.createdAt.localeCompare(a.createdAt) || b.number - a.number;
    if (order === "priority") {
      return priorityRank(a.priority) - priorityRank(b.priority) || byUpdated(a, b);
    }
    return byUpdated(a, b);
  });
}

/** What the board and list show: a search query and property filters (empty = any). */
export type TaskFilters = {
  query: string;
  priorities: TaskPriority[];
  /** Workspace ids, where the list is of several. */
  workspaces: string[];
  /** Member (user) ids; `"none"` matches unassigned tasks. */
  assignees: string[];
  /** Label ids: a task with any of them matches; `"none"` matches tasks without labels. */
  labels: string[];
};

export const EMPTY_FILTERS: TaskFilters = {
  query: "",
  priorities: [],
  workspaces: [],
  assignees: [],
  labels: [],
};

export const filterCount = (filters: TaskFilters) =>
  filters.priorities.length +
  filters.workspaces.length +
  filters.assignees.length +
  filters.labels.length;

export function matchesFilters(task: ListedTask, filters: TaskFilters) {
  const query = filters.query.trim().toLowerCase();
  if (query) {
    const key = taskKey(task).toLowerCase();
    if (
      !task.title.toLowerCase().includes(query) &&
      key !== query &&
      key.slice(1) !== query
    ) {
      return false;
    }
  }
  if (filters.priorities.length && !filters.priorities.includes(task.priority)) return false;
  if (filters.workspaces.length && !filters.workspaces.includes(task.workspace?.id ?? "")) return false;
  if (filters.assignees.length && !filters.assignees.includes(task.assigneeId ?? "none")) {
    return false;
  }
  if (filters.labels.length) {
    const none = !task.labelIds.length && filters.labels.includes("none");
    if (!none && !task.labelIds.some((id) => filters.labels.includes(id))) return false;
  }
  return true;
}

const SHORT_DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const SHORT_DATE_YEAR = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const FULL_DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/** "Nov 12", or "Nov 12, 2025" outside the current year. */
export function shortDate(iso: string) {
  const date = new Date(iso);
  return (date.getFullYear() === new Date().getFullYear() ? SHORT_DATE : SHORT_DATE_YEAR).format(date);
}

/** "Nov 12, 2026, 11:24 AM": for tooltips and the details panel. */
export const fullDate = (iso: string) => FULL_DATE.format(new Date(iso));

/** "just now", "5m ago", "3h ago", "2d ago", then the date. */
export function timeAgo(iso: string) {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return shortDate(iso);
}

export function messageOf(err: unknown, fallback: string) {
  return err instanceof Error && err.message ? err.message : fallback;
}
