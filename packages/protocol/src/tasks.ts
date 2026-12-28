// Contract between the `/api/tasks` route handlers and the frontend.
//
// Tasks follow a Linear-style workflow: backlog -> todo -> in progress ->
// in review -> done, with `cancelled` as the other way to close one. Each
// task has a per-workspace number (its key, e.g. `#12`), a priority, an
// optional assignee from the workspace's members, labels from the workspace's
// set and an activity log: what changed, plus comments. Every entry records
// who made the change: a person or an agent run.
//
// Only people own tasks: the assignee is the one who
// starts a manager on the task, with their own agents and model secrets.

import type { RunStatus, WorkspaceRef } from "./sessions.ts";

export const TASK_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "cancelled",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const isTaskStatus = (value: unknown): value is TaskStatus =>
  typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);

/** Status names for server-side text (trigger summaries, log lines). */
export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
  cancelled: "Cancelled",
};

export const taskStatusLabel = (status: TaskStatus) => TASK_STATUS_LABELS[status];

/** Most to least pressing; `none` means not prioritized yet. */
export const TASK_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;

export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const isTaskPriority = (value: unknown): value is TaskPriority =>
  typeof value === "string" && (TASK_PRIORITIES as readonly string[]).includes(value);

/** Priority names for server-side text (trigger summaries, log lines). */
export const TASK_PRIORITY_LABELS: Record<TaskPriority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "No priority",
};

export const taskPriorityLabel = (priority: TaskPriority) => TASK_PRIORITY_LABELS[priority];

export const TASK_LIMITS = {
  title: 200,
  description: 10_000,
  comment: 10_000,
  /** A label's name, in characters. */
  labelName: 40,
  /** A label's description, in characters. */
  labelDescription: 300,
  /** Labels on one task. */
  labelsPerTask: 20,
  /** Labels a workspace can define. */
  labelsPerWorkspace: 200,
} as const;

/**
 * The colors a label can have, by name. The UI maps each to a swatch that
 * reads in light and dark themes; agents and the API pick one by name.
 */
export const TASK_LABEL_COLORS = [
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "violet",
  "purple",
  "pink",
] as const;

export type TaskLabelColor = (typeof TASK_LABEL_COLORS)[number];

export const isTaskLabelColor = (value: unknown): value is TaskLabelColor =>
  typeof value === "string" && (TASK_LABEL_COLORS as readonly string[]).includes(value);

/**
 * One of the workspace's labels. Tasks carry the ids
 * of theirs (`Task.labelIds`), so renaming or recoloring a label shows on
 * every task that has it. Names are unique in a workspace, ignoring case.
 */
export type TaskLabel = {
  id: string;
  name: string;
  color: TaskLabelColor;
  /** What the label means, for the people and agents choosing it. May be empty. */
  description: string;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
};

/** A label as it was when an activity entry or a trigger event was written. */
export type TaskLabelRef = { id: string; name: string; color: TaskLabelColor };

export type Task = {
  id: string;
  /** Sequential per workspace, never reused. Shown as the task's key. */
  number: number;
  title: string;
  /** May be empty. Markdown. */
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  /**
   * The member the task is assigned to (a user id); `null` when unassigned.
   * Only they can start a manager on it.
   */
  assigneeId: string | null;
  /**
   * The ids of the task's labels (`TaskLabel`), in the order they were added.
   * Empty when it has none.
   */
  labelIds: string[];
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
  /** ISO 8601. When the task was first marked done; `null` unless it is done. */
  completedAt: string | null;
  /**
   * ISO 8601. When the task was archived; `null` unless it is. Archiving only
   * hides a task: it keeps its status, activity and session, and the API
   * leaves it out of the board unless the request asks for archived tasks.
   */
  archivedAt: string | null;
};

/** An agent as it was when an activity entry was written. */
export type TaskAgentRef = { id: string; name: string };

/**
 * An assignee as it was when an activity entry or trigger event was written:
 * a member (`id` is a user id). Entries written before tasks were assigned to
 * people name an agent, and say so with `agent: true`.
 */
export type TaskAssigneeRef = { id: string; name: string; agent?: true };

/** Who made a change to a task. */
export type TaskActor =
  | { kind: "user" }
  | { kind: "agent"; agent: TaskAgentRef; runId: string; sessionId: string };

/** One entry of a task's activity log, oldest first. */
export type TaskActivity = {
  id: string;
  taskId: string;
  /** ISO 8601 */
  createdAt: string;
  actor: TaskActor;
} & (
  | { kind: "created" }
  | { kind: "comment"; body: string }
  | { kind: "status"; from: TaskStatus; to: TaskStatus }
  | { kind: "priority"; from: TaskPriority; to: TaskPriority }
  | { kind: "assignee"; from: TaskAssigneeRef | null; to: TaskAssigneeRef | null }
  | {
      /** Labels were added to the task, taken off it, or both, in one change. */
      kind: "labels";
      added: TaskLabelRef[];
      removed: TaskLabelRef[];
    }
  | { kind: "title"; from: string; to: string }
  | {
      kind: "subagent";
      subagentId: string;
      sessionId: string;
      agent: TaskAgentRef;
      /** `queued` when started, then the terminal status. */
      status: RunStatus;
    }
  | {
      /** A manager was started on the task, in the task's session. */
      kind: "session";
      sessionId: string;
      agent: TaskAgentRef;
    }
);

export type TaskActivityKind = TaskActivity["kind"];

/**
 * Where the task's manager is, for the board and the task page:
 * - `queued`, `running`: a run of the task's session is in progress.
 * - `waiting`: the manager ended its turn while subagents it started work.
 * - `completed`, `cancelled`, `failed`: how its last run ended.
 * - `idle`: the session has no run yet.
 */
export type TaskSessionState =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "cancelled"
  | "failed"
  | "idle";

/**
 * The task's session: the conversation of the manager working on the task. A task has at most one; it is created the first
 * time its assignee starts a manager on it. It isn't on anyone's sidebar:
 * every member follows it on the task's page.
 */
export type TaskSession = {
  id: string;
  /** The manager of its latest run: one of `userId`'s agents. */
  agentId: string | null;
  /**
   * The member whose manager works in it: the assignee who last started it.
   * Its runs use their agents and model secrets.
   */
  userId: string | null;
  state: TaskSessionState;
  /** The run in progress, to stop it. */
  activeRunId: string | null;
  /** Why the last run failed. */
  error?: string;
  /** ISO 8601 */
  updatedAt: string;
};

/** What a member assigning a task to themselves (or Start) did with its session. */
export type TaskSessionStart =
  /**
   * A run of the manager is queued in the task's session. `task` is the task
   * as starting left it (assigned, moved to in progress) and `activity` the
   * entries that added.
   */
  | { status: "started"; session: TaskSession; task: Task; activity: TaskActivity[] }
  /** The session already has a run in progress; the new manager takes the next turn. */
  | { status: "busy"; session: TaskSession; message: string }
  /** Nothing started: the member has no manager that can run, say. */
  | { status: "failed"; message: string };

/** `GET /api/tasks`: the tasks, and the sessions of those that have one, by task id. */
export type TasksResponse = { tasks: Task[]; sessions?: Record<string, TaskSession> };

/** `GET /api/tasks/:id` */
export type TaskDetailResponse = {
  task: Task;
  activity: TaskActivity[];
  /** The task's session, or `null` while no manager was started on it. */
  session?: TaskSession | null;
};

/**
 * `PATCH /api/tasks/:id`: the task, and the activity entries the change
 * added. `start` is set when the member assigned the task to themselves.
 */
export type UpdateTaskResponse = {
  task: Task;
  activity: TaskActivity[];
  start?: TaskSessionStart;
};

/** `POST /api/tasks` (201). `start` is set when the member created the task assigned to themselves. */
export type CreateTaskResponse = { task: Task; start?: TaskSessionStart };

/**
 * Body of `POST /api/tasks/:id/session`: start one of your managers on the
 * task, in its session. Only the task's assignee may (an unassigned task is
 * assigned to whoever starts it). Returns `StartTaskSessionResponse` (202),
 * 403 for anyone else, or 409 while a run of the session is in progress.
 */
export type StartTaskSessionRequest = {
  /** One of your managers; defaults to the session's last one, then your default manager. */
  agentId?: string;
  /** What to tell it besides the task's brief. */
  message?: string;
};

export type StartTaskSessionResponse = Omit<Extract<TaskSessionStart, { status: "started" }>, "status">;

/** Body of `POST /api/tasks`. */
export type CreateTaskRequest = {
  title: string;
  description?: string;
  /** Defaults to `backlog`. */
  status?: TaskStatus;
  /** Defaults to `none`. */
  priority?: TaskPriority;
  /** A member of the workspace (user id). */
  assigneeId?: string | null;
  /** Ids of the workspace's labels to put on the task. */
  labelIds?: string[];
  /**
   * `true`: when `assigneeId` is the member making the request, start their
   * default manager on the task in the task's session.
   * Defaults to false: assigning only records the assignee, who starts a
   * manager from the task's page. Assigning someone else never starts
   * anything: only the assignee starts a manager.
   */
  startSession?: boolean;
};

/** Body of `PATCH /api/tasks/:id`. Omitted fields are left as they are. */
export type UpdateTaskRequest = {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  /** A member of the workspace (user id); `null` unassigns. */
  assigneeId?: string | null;
  /** Replace the task's labels with these (label ids); `[]` takes them all off. */
  labelIds?: string[];
  /**
   * Put these labels on the task, keeping the ones it has. Applied after
   * `labelIds`. Adding and removing one at a time can't undo a label someone
   * else changed meanwhile, which replacing the whole set could.
   */
  addLabelIds?: string[];
  /** Take these labels off the task. Applied after `addLabelIds`. */
  removeLabelIds?: string[];
  /**
   * `true` archives the task (it leaves the board; nothing is deleted),
   * `false` restores it. Keeping the first `archivedAt` makes re-archiving a
   * no-op, so unarchiving shows the task again where it was.
   */
  archived?: boolean;
  /** As in `CreateTaskRequest`: `true` starts your manager when you assign yourself. */
  startSession?: boolean;
};

/**
 * Body of `POST /api/tasks/archive`: archive (or restore) many tasks at once,
 * for the board's per-column "Archive all". Ids of other workspaces (or ones
 * that don't exist) change nothing.
 */
export type ArchiveTasksRequest = {
  /** The tasks to change. */
  ids?: string[];
  /** Or: every task in this status. `ids` wins when both are given. */
  status?: TaskStatus;
  /** Defaults to `true`; `false` restores instead of archiving. */
  archived?: boolean;
};

/** `POST /api/tasks/archive`: how many tasks changed. */
export type ArchiveTasksResponse = { count: number };

/** Body of `POST /api/tasks/:id/comments`. Returns `{ comment: TaskActivity }`. */
export type CreateTaskCommentRequest = { body: string };

/** `GET /api/tasks/labels`: the workspace's labels, by name. */
export type TaskLabelsResponse = { labels: TaskLabel[] };

/** Body of `POST /api/tasks/labels`. Returns `{ label: TaskLabel }` (201). */
export type CreateTaskLabelRequest = {
  name: string;
  /** Defaults to `gray`. */
  color?: TaskLabelColor;
  description?: string;
};

/**
 * Body of `PATCH /api/tasks/labels/:id`. Omitted fields are left as they are.
 * Returns `{ label: TaskLabel }`.
 */
export type UpdateTaskLabelRequest = {
  name?: string;
  color?: TaskLabelColor;
  description?: string;
};

/**
 * `DELETE /api/tasks/labels/:id`: the label is taken off every task that has
 * it (archived ones too) and deleted. `tasks` is how many had it.
 */
export type DeleteTaskLabelResponse = { tasks: number };

/** A row of `GET /api/tasks`: a task assigned to the caller, in any workspace they can open. */
export type AccountTask = Task & { workspace: WorkspaceRef };

/** A label in `GET /api/tasks`, which has those of several workspaces. */
export type AccountTaskLabel = TaskLabel & { workspaceId: string };

export type AccountTasksResponse = {
  tasks: AccountTask[];
  /** The labels of those tasks' workspaces. */
  labels: AccountTaskLabel[];
  /** The sessions of the tasks that have one, by task id. */
  sessions: Record<string, TaskSession>;
};

/** `GET /api/tasks/:id` */
export type AccountTaskDetailResponse = TaskDetailResponse & { workspace: WorkspaceRef };
