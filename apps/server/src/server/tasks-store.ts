// Tasks store (tables in `./db/schema.ts`).
//
// Every change to a task and the activity entries it produces are written in
// one transaction, so the activity log never disagrees with the task. A
// task's number comes from its workspace's counter (`next_task_number`),
// incremented under the workspace row's lock, so numbers are unique and never
// reused, even after a task is deleted.
//
// Tasks are assigned to members, never to agents:
// `tasks.assignee_user_id`, checked on write to be one of the workspace's.
//
// Labels are the workspace's `task_labels` rows; a
// task keeps the ids of its own in `tasks.label_ids`. A task taking a label
// locks the label's row (`for share`) and deleting a label takes its id off
// every task in the same transaction, so a task never keeps a deleted label.
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import {
  type ArchiveTasksRequest,
  type CreateTaskLabelRequest,
  type CreateTaskRequest,
  isTaskLabelColor,
  isTaskPriority,
  isTaskStatus,
  TASK_LABEL_COLORS,
  TASK_LIMITS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Task,
  type TaskActor,
  type TaskActivity,
  type TaskAgentRef,
  type TaskAssigneeRef,
  type TaskDetailResponse,
  type TaskLabel,
  type TaskLabelRef,
  type UpdateTaskLabelRequest,
  type UpdateTaskRequest,
  type UpdateTaskResponse,
} from "@apex/protocol/tasks";
import type { TaskEvent } from "@apex/protocol/workflows";

import { db, isUuid, jsonIncludes, type Tx } from "./db/index.ts";
import {
  sessions,
  type TaskActivityRow,
  taskActivity,
  type TaskLabelRow,
  taskLabels,
  type TaskRow,
  tasks,
  users,
  workspaceMembers,
  workspaces,
} from "./db/schema.ts";
import { notifyTaskCommentInTx, notifyTaskStatusInTx } from "./inbox-produce.ts";
import { dispatchTaskEvents } from "./workflow-triggers.ts";

/** A bad task request. `status` is the HTTP status the route should return. */
export class TaskError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "TaskError";
  }
}

export const toTask = (row: TaskRow): Task => ({
  id: row.id,
  number: row.number,
  title: row.title,
  description: row.description,
  status: row.status,
  priority: row.priority,
  assigneeId: row.assigneeUserId,
  labelIds: row.labelIds,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  completedAt: row.completedAt?.toISOString() ?? null,
  archivedAt: row.archivedAt?.toISOString() ?? null,
});

export const toTaskLabel = (row: TaskLabelRow): TaskLabel => ({
  id: row.id,
  name: row.name,
  color: isTaskLabelColor(row.color) ? row.color : "gray",
  description: row.description,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const labelRef = (row: TaskLabelRow): TaskLabelRef => ({
  id: row.id,
  name: row.name,
  color: isTaskLabelColor(row.color) ? row.color : "gray",
});

const toActivity = (row: TaskActivityRow): TaskActivity =>
  ({
    ...row.data,
    id: row.id,
    taskId: row.taskId,
    kind: row.kind,
    createdAt: row.createdAt.toISOString(),
    actor: row.actor,
  }) as TaskActivity;

/** An activity entry to insert: its kind and the kind's fields. */
type NewActivity = { [K in TaskActivity["kind"]]: Omit<Extract<TaskActivity, { kind: K }>, "id" | "taskId" | "createdAt" | "actor"> }[TaskActivity["kind"]];

/** Statuses that close a task; leaving one of them reopens it. */
const CLOSED_STATUSES = new Set(["done", "cancelled"]);

/**
 * The trigger events one edit produces. A status move to `done` also fires
 * `completed`, and leaving done/cancelled fires `reopened`, so a workflow can
 * watch either the generic or the friendly event without missing it.
 */
function taskEventsOf(changes: NewActivity[]): TaskEvent[] {
  const events: TaskEvent[] = [];
  for (const change of changes) {
    switch (change.kind) {
      case "status": {
        events.push({ on: "status_changed", from: change.from, to: change.to });
        if (change.to === "done" && change.from !== "done") {
          events.push({ on: "completed", from: change.from });
        } else if (CLOSED_STATUSES.has(change.from) && !CLOSED_STATUSES.has(change.to)) {
          events.push({ on: "reopened", from: change.from, to: change.to });
        }
        break;
      }
      case "priority":
        events.push({ on: "priority_changed", from: change.from, to: change.to });
        break;
      case "assignee":
        events.push({ on: "assigned", from: change.from, to: change.to });
        break;
      case "labels":
        for (const label of change.added) events.push({ on: "label_added", label });
        break;
      default:
        break;
    }
  }
  return events;
}

/** Fire the task-event workflows that watch for these changes. */
async function dispatchTaskChanges(
  tx: Tx,
  workspaceId: string,
  task: TaskRow,
  changes: NewActivity[],
  actor: TaskActor
): Promise<void> {
  for (const event of taskEventsOf(changes)) {
    await dispatchTaskEvents(tx, { workspaceId, task, event, actor });
  }
}

async function insertActivity(
  tx: Tx,
  taskId: string,
  entries: NewActivity[],
  at: Date,
  actor: TaskActor
) {
  if (!entries.length) return [];
  const rows = await tx
    .insert(taskActivity)
    .values(entries.map(({ kind, ...data }) => ({ taskId, kind, data, actor, createdAt: at })))
    .returning();
  return rows.map(toActivity);
}

/** Which tasks a listing includes: the board's by default (archived ones are hidden). */
export type TaskArchiveFilter = "exclude" | "include" | "only";

/** Whether `value` picks which tasks a list includes. */
export const isTaskArchiveFilter = (value: string): value is TaskArchiveFilter =>
  value === "exclude" || value === "include" || value === "only";

/** The workspace's tasks, oldest first. Archived tasks are left out unless asked for. */
export async function listTasks(
  workspaceId: string,
  options: { archived?: TaskArchiveFilter } = {}
): Promise<Task[]> {
  const archived = options.archived ?? "exclude";
  const filters = [eq(tasks.workspaceId, workspaceId)];
  if (archived === "exclude") filters.push(isNull(tasks.archivedAt));
  else if (archived === "only") filters.push(isNotNull(tasks.archivedAt));
  const rows = await db()
    .select()
    .from(tasks)
    .where(and(...filters))
    .orderBy(asc(tasks.number));
  return rows.map(toTask);
}

/** A task and its activity log (oldest first). `null` if it doesn't exist. */
export async function getTask(
  id: string,
  workspaceId: string,
  activityLimit?: number,
  /** Read inside this transaction instead of on a pooled connection. */
  tx?: Tx
): Promise<TaskDetailResponse | null> {
  if (!isUuid(id)) return null;
  const q = tx ?? db();
  const [row] = await q
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, workspaceId)));
  if (!row) return null;
  const rows = activityLimit
    ? (
        await q
          .select()
          .from(taskActivity)
          .where(eq(taskActivity.taskId, id))
          .orderBy(desc(taskActivity.createdAt), desc(taskActivity.id))
          .limit(activityLimit)
      ).reverse()
    : await q
        .select()
        .from(taskActivity)
        .where(eq(taskActivity.taskId, id))
        .orderBy(asc(taskActivity.createdAt), asc(taskActivity.id));
  return { task: toTask(row), activity: rows.map(toActivity) };
}

export async function createTask(
  body: unknown,
  workspaceId: string,
  actor: TaskActor = { kind: "user" }
): Promise<Task> {
  return db().transaction((tx) => createTaskInTx(tx, body, workspaceId, actor));
}

/** Create a task as part of an existing transaction. */
export async function createTaskInTx(
  tx: Tx,
  body: unknown,
  workspaceId: string,
  actor: TaskActor = { kind: "user" }
): Promise<Task> {
  const input = asObject(body) as CreateTaskRequest;
  const title = normalizeTitle(input.title);
  const description = normalizeDescription(input.description);
  const status = input.status === undefined ? "backlog" : checkStatus(input.status);
  const priority = input.priority === undefined ? "none" : checkPriority(input.priority);
  const labelIds = input.labelIds === undefined ? [] : checkLabelIds(input.labelIds, "labelIds");
  if (labelIds.length > TASK_LIMITS.labelsPerTask) {
    throw new TaskError(`A task can have at most ${TASK_LIMITS.labelsPerTask} labels`, 400);
  }

  const assignee = await resolveAssignee(tx, input.assigneeId, workspaceId);
  const labels = await lockLabels(tx, labelIds, workspaceId);
  const [counter] = await tx
    .update(workspaces)
    .set({ nextTaskNumber: sql`${workspaces.nextTaskNumber} + 1` })
    .where(eq(workspaces.id, workspaceId))
    .returning({ next: workspaces.nextTaskNumber });
  if (!counter) throw new TaskError("Workspace not found", 404);

  const now = new Date();
  const [row] = await tx
    .insert(tasks)
    .values({
      workspaceId,
      number: counter.next - 1,
      title,
      description,
      status,
      priority,
      assigneeUserId: assignee?.id ?? null,
      labelIds,
      createdAt: now,
      updatedAt: now,
      completedAt: status === "done" ? now : null,
    })
    .returning();
  await insertActivity(tx, row.id, [{ kind: "created" }], now, actor);
  await dispatchTaskEvents(tx, {
    workspaceId,
    task: row,
    event: { on: "created" },
    actor,
  });
  if (assignee) {
    await dispatchTaskEvents(tx, {
      workspaceId,
      task: row,
      event: { on: "assigned", from: null, to: assignee },
      actor,
    });
  }
  // A task created with labels got them, as far as a workflow watching for
  // a label is concerned.
  for (const label of labels) {
    await dispatchTaskEvents(tx, {
      workspaceId,
      task: row,
      event: { on: "label_added", label: labelRef(label) },
      actor,
    });
  }
  return toTask(row);
}

/** Update a task. Returns `null` if it doesn't exist. */
export async function updateTask(
  id: string,
  body: unknown,
  workspaceId: string,
  actor: TaskActor = { kind: "user" }
): Promise<UpdateTaskResponse | null> {
  return db().transaction((tx) => updateTaskInTx(tx, id, body, workspaceId, actor));
}

/** Update a task as part of an existing transaction. */
export async function updateTaskInTx(
  tx: Tx,
  id: string,
  body: unknown,
  workspaceId: string,
  actor: TaskActor = { kind: "user" }
): Promise<UpdateTaskResponse | null> {
  if (!isUuid(id)) return null;
  const input = asObject(body) as UpdateTaskRequest;
  if (
    input.title === undefined &&
    input.description === undefined &&
    input.status === undefined &&
    input.priority === undefined &&
    input.assigneeId === undefined &&
    input.labelIds === undefined &&
    input.addLabelIds === undefined &&
    input.removeLabelIds === undefined &&
    input.archived === undefined
  ) {
    throw new TaskError(
      "Provide `title`, `description`, `status`, `priority`, `assigneeId`, `labelIds`, `addLabelIds`, `removeLabelIds` or `archived`",
      400
    );
  }
  const title = input.title === undefined ? undefined : normalizeTitle(input.title);
  const description =
    input.description === undefined ? undefined : normalizeDescription(input.description);
  const status = input.status === undefined ? undefined : checkStatus(input.status);
  const priority = input.priority === undefined ? undefined : checkPriority(input.priority);
  const archived = input.archived === undefined ? undefined : checkBoolean(input.archived);
  const setLabels =
    input.labelIds === undefined ? undefined : checkLabelIds(input.labelIds, "labelIds");
  const addLabels =
    input.addLabelIds === undefined ? [] : checkLabelIds(input.addLabelIds, "addLabelIds");
  const removeLabels =
    input.removeLabelIds === undefined ? [] : checkLabelIds(input.removeLabelIds, "removeLabelIds");

  const [current] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, workspaceId)));
  if (!current) return null;

  const changes: NewActivity[] = [];
  const patch: Partial<typeof tasks.$inferInsert> = {};

  if (title !== undefined && title !== current.title) {
    patch.title = title;
    changes.push({ kind: "title", from: current.title, to: title });
  }
  if (description !== undefined && description !== current.description) {
    patch.description = description;
  }
  if (status !== undefined && status !== current.status) {
    patch.status = status;
    changes.push({ kind: "status", from: current.status, to: status });
  }
  if (priority !== undefined && priority !== current.priority) {
    patch.priority = priority;
    changes.push({ kind: "priority", from: current.priority, to: priority });
  }
  if (input.assigneeId !== undefined && input.assigneeId !== current.assigneeUserId) {
    const to = await resolveAssignee(tx, input.assigneeId, workspaceId);
    const from = current.assigneeUserId ? await userRef(tx, current.assigneeUserId) : null;
    patch.assigneeUserId = to?.id ?? null;
    changes.push({ kind: "assignee", from, to });
  }
  if (setLabels !== undefined || addLabels.length || removeLabels.length) {
    const labelChange = await labelsChange(
      tx,
      current,
      { set: setLabels, add: addLabels, remove: removeLabels },
      workspaceId
    );
    if (labelChange) {
      patch.labelIds = labelChange.labelIds;
      changes.push(labelChange.change);
    }
  }
  // Archiving is organization, not a change to the task: it gets no activity
  // entry and leaves `updatedAt` alone, so the board's order doesn't move.
  // Re-archiving keeps the first time, as a session does when it is archived.
  if (archived !== undefined && archived !== (current.archivedAt !== null)) {
    patch.archivedAt = archived ? new Date() : null;
  }

  if (!Object.keys(patch).length) return { task: toTask(current), activity: [] };

  const now = new Date();
  const nextStatus = patch.status ?? current.status;
  // Only an archive on its own leaves the task's last change where it was.
  const contentChanged = Object.keys(patch).some((key) => key !== "archivedAt");
  const [row] = await tx
    .update(tasks)
    .set({
      ...patch,
      ...(contentChanged && {
        updatedAt: now,
        // Keep the first time the task was completed; clear it if it reopens.
        completedAt: nextStatus === "done" ? (current.completedAt ?? now) : null,
      }),
    })
    .where(eq(tasks.id, id))
    .returning();
  const activity = await insertActivity(tx, id, changes, now, actor);
  await dispatchTaskChanges(tx, workspaceId, row, changes, actor);
  // An agent's status move is news to the user whose session it ran in; a
  // move made from the board is the user's own doing and never notifies.
  const statusChange = changes.find(
    (change): change is Extract<NewActivity, { kind: "status" }> => change.kind === "status"
  );
  if (statusChange) {
    await notifyTaskStatusInTx(tx, row, statusChange.from, statusChange.to, actor);
  }
  return { task: toTask(row), activity };
}

/**
 * Delete a task and its activity. Returns `false` if it doesn't exist. Its
 * session goes first, the way deleting a chat goes:
 * its runs and its subagents' runs are stopped and its files removed. The
 * foreign key would cascade the rows, but not stop the runs or the files.
 */
export async function deleteTask(id: string, workspaceId: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const [session] = await db()
    .select({ id: sessions.id })
    .from(sessions)
    .innerJoin(tasks, eq(tasks.id, sessions.taskId))
    .where(and(eq(sessions.taskId, id), eq(tasks.workspaceId, workspaceId)));
  if (session) {
    const { deleteTaskSession } = await import("./sessions-store.ts");
    await deleteTaskSession(session.id, workspaceId);
  }
  const deleted = await db()
    .delete(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, workspaceId)))
    .returning({ id: tasks.id });
  return deleted.length > 0;
}

/**
 * Archive (or restore) many tasks at once: the board's per-column "Archive
 * all". Archiving only hides tasks, so nothing else about them changes: their
 * status, activity, session and runs stay, and restoring puts them back where
 * they were. `ids` names the tasks (the ones a column shows, filters
 * included); `status` takes every task in that column instead. Returns how
 * many changed; ids of another workspace (or ones that don't exist) change
 * nothing.
 */
export async function setTasksArchived(workspaceId: string, body: unknown): Promise<number> {
  const input = asObject(body) as ArchiveTasksRequest;
  const archived = input.archived === undefined ? true : checkBoolean(input.archived);
  const ids = input.ids === undefined ? undefined : checkIds(input.ids);
  const status = input.status === undefined ? undefined : checkStatus(input.status);
  if (!ids?.length && !status) {
    throw new TaskError("Provide `ids` or a `status`", 400);
  }

  const filters = [eq(tasks.workspaceId, workspaceId)];
  if (ids?.length) filters.push(inArray(tasks.id, ids));
  else filters.push(eq(tasks.status, status!));
  // Only the tasks that actually change are counted.
  filters.push(archived ? isNull(tasks.archivedAt) : isNotNull(tasks.archivedAt));
  const rows = await db()
    .update(tasks)
    .set({ archivedAt: archived ? new Date() : null })
    .where(and(...filters))
    .returning({ id: tasks.id });
  return rows.length;
}

/** Comment on a task. Returns `null` if the task doesn't exist. */
export async function addComment(
  taskId: string,
  body: unknown,
  workspaceId: string,
  actor: TaskActor = { kind: "user" }
): Promise<TaskActivity | null> {
  return db().transaction((tx) => addCommentInTx(tx, taskId, body, workspaceId, actor));
}

/** Comment on a task as part of an existing transaction. */
export async function addCommentInTx(
  tx: Tx,
  taskId: string,
  body: unknown,
  workspaceId: string,
  actor: TaskActor = { kind: "user" }
): Promise<TaskActivity | null> {
  if (!isUuid(taskId)) return null;
  const text = normalizeComment(asObject(body).body);
  const now = new Date();
  const [task] = await tx
    .update(tasks)
    .set({ updatedAt: now })
    .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
    .returning();
  if (!task) return null;
  const [comment] = await insertActivity(tx, taskId, [{ kind: "comment", body: text }], now, actor);
  if (!comment) return null;
  await dispatchTaskEvents(tx, {
    workspaceId,
    task,
    event: { on: "comment_added", body: text, by: actor.kind },
    actor,
  });
  // A comment that `@`-names a member drops a mention in that member's inbox.
  await notifyTaskCommentInTx(tx, task, text, actor);
  return comment;
}

/** Delete a comment. Returns `false` if it (or its task) doesn't exist. */
export async function deleteComment(
  taskId: string,
  commentId: string,
  workspaceId: string
): Promise<boolean> {
  if (!isUuid(taskId) || !isUuid(commentId)) return false;
  const deleted = await db()
    .delete(taskActivity)
    .where(
      and(
        eq(taskActivity.id, commentId),
        eq(taskActivity.taskId, taskId),
        eq(taskActivity.kind, "comment"),
        inArray(
          taskActivity.taskId,
          db()
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
        )
      )
    )
    .returning({ id: taskActivity.id });
  return deleted.length > 0;
}

/** How a member is named in activity and tool output: their name, else their email's local part. */
const memberName = (row: { name: string; email: string }) =>
  row.name.trim() || row.email.split("@")[0] || row.email;

/**
 * The workspace member `value` names: their user id, their email, or their
 * name (ignoring case; it must name only one member). `null` unassigns.
 * Tasks are assigned to people only: an agent's
 * name is refused like any unknown name.
 */
export async function resolveAssigneeRef(
  tx: Tx,
  value: unknown,
  workspaceId: string
): Promise<TaskAssigneeRef | null> {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw new TaskError("`assignee` must be a member of this workspace: their id, email or name", 400);
  }
  const ref = value.trim();
  const members = await tx
    .select({ id: users.id, name: users.name, email: users.email })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(eq(workspaceMembers.workspaceId, workspaceId));
  const lower = ref.toLowerCase();
  const byId = members.find((m) => m.id === ref);
  const byEmail = members.find((m) => m.email === lower);
  const byName = members.filter(
    (m) => memberName(m).toLowerCase() === lower || m.name.trim().toLowerCase() === lower
  );
  const member = byId ?? byEmail ?? (byName.length === 1 ? byName[0] : undefined);
  if (!member) {
    if (byName.length > 1) {
      throw new TaskError(
        `More than one member is called "${ref}": name them by email (${byName.map((m) => m.email).join(", ")}).`,
        400
      );
    }
    throw new TaskError(
      `No member "${ref}" in this workspace. Tasks are assigned to people: name a member by id, email or name.`,
      400
    );
  }
  return { id: member.id, name: memberName(member) };
}

/** The member `value` (a user id) names, or a 400 when it isn't one of the workspace's. */
async function resolveAssignee(
  tx: Tx,
  value: unknown,
  workspaceId: string
): Promise<TaskAssigneeRef | null> {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !isUuid(value)) {
    throw new TaskError("`assigneeId` must be the user id of a member of this workspace", 400);
  }
  return resolveAssigneeRef(tx, value, workspaceId);
}

/**
 * Resolve a task reference: a number, `"#12"` or a UUID, always within the
 * workspace. Throws `TaskError` (404) when there is no such task.
 */
export async function resolveTaskRef(
  tx: Tx,
  ref: unknown,
  workspaceId: string
): Promise<TaskRow> {
  let row: TaskRow | undefined;
  let label: string;
  if (typeof ref === "number" && Number.isSafeInteger(ref) && ref > 0 && ref <= 2_147_483_647) {
    label = `#${ref}`;
    [row] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.number, ref)));
  } else if (typeof ref === "string" && ref.trim()) {
    const value = ref.trim();
    const number = /^#?(\d+)$/.exec(value);
    const n = number ? Number(number[1]) : NaN;
    if (number && Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647) {
      label = `#${n}`;
      [row] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.number, n)));
    } else if (isUuid(value)) {
      label = value;
      [row] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, value)));
    } else {
      throw new TaskError(`No task "${value}" in this workspace.`, 404);
    }
  } else {
    throw new TaskError("`task` must be a task number or id", 400);
  }
  if (!row) throw new TaskError(`No task ${label} in this workspace.`, 404);
  return row;
}

/** Add the `subagent` activity entry for a task. */
export async function addSubagentActivity(
  tx: Tx,
  taskId: string,
  entry: {
    subagentId: string;
    sessionId: string;
    agent: TaskAgentRef;
    status: "queued" | "running" | "completed" | "cancelled" | "failed";
  },
  actor: TaskActor
) {
  const [activity] = await insertActivity(
    tx,
    taskId,
    [{ kind: "subagent", ...entry }],
    new Date(),
    actor
  );
  return activity;
}

/** Add the `session` activity entry: a manager was started on the task. */
export async function addSessionActivity(
  tx: Tx,
  taskId: string,
  entry: { sessionId: string; agent: TaskAgentRef },
  actor: TaskActor
) {
  return insertActivity(tx, taskId, [{ kind: "session", ...entry }], new Date(), actor);
}

/**
 * An agent starts working on a task (a subagent's, or a task session's
 * manager): move it to `in_progress` if it is still backlog or todo. The
 * assignee stays: agents never own tasks. Records
 * the change with `actor` (the manager run) as actor. The task row is locked
 * and read again, so a concurrent edit isn't overwritten; returns the task as
 * it now is, with the activity entries it added.
 */
export async function startTaskWork(
  tx: Tx,
  taskId: string,
  actor: TaskActor
): Promise<{ task: TaskRow; activity: TaskActivity[] } | null> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) return null;
  if (task.status !== "backlog" && task.status !== "todo") return { task, activity: [] };
  return writeChanges(tx, task, { status: "in_progress" }, [
    { kind: "status", from: task.status, to: "in_progress" },
  ], actor);
}

/**
 * Assign a task to a member (a task's Start pressed on an unassigned task).
 * The row is locked and read again; returns the task as it now is, with the
 * activity entries it added.
 */
export async function assignTaskToUser(
  tx: Tx,
  taskId: string,
  userId: string,
  actor: TaskActor
): Promise<{ task: TaskRow; activity: TaskActivity[] } | null> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) return null;
  if (task.assigneeUserId === userId) return { task, activity: [] };
  const to = await userRef(tx, userId);
  if (!to) return { task, activity: [] };
  const from = task.assigneeUserId ? await userRef(tx, task.assigneeUserId) : null;
  return writeChanges(tx, task, { assigneeUserId: userId }, [{ kind: "assignee", from, to }], actor);
}

/** Write a locked task's `patch` with its activity entries and workflow triggers. */
async function writeChanges(
  tx: Tx,
  task: TaskRow,
  patch: Partial<typeof tasks.$inferInsert>,
  changes: NewActivity[],
  actor: TaskActor
): Promise<{ task: TaskRow; activity: TaskActivity[] }> {
  const now = new Date();
  const [updated] = await tx
    .update(tasks)
    .set({ ...patch, updatedAt: now })
    .where(eq(tasks.id, task.id))
    .returning();
  const activity = await insertActivity(tx, task.id, changes, now, actor);
  await dispatchTaskChanges(tx, task.workspaceId, updated, changes, actor);
  return { task: updated, activity };
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** The workspace's labels, by name (ignoring case). */
export async function listTaskLabels(workspaceId: string, tx?: Tx): Promise<TaskLabel[]> {
  const rows = await (tx ?? db())
    .select()
    .from(taskLabels)
    .where(eq(taskLabels.workspaceId, workspaceId))
    .orderBy(sql`lower(${taskLabels.name})`, asc(taskLabels.createdAt));
  return rows.map(toTaskLabel);
}

/** Create a label. Names are unique per workspace, ignoring case (409). */
export async function createTaskLabel(workspaceId: string, body: unknown): Promise<TaskLabel> {
  const input = asObject(body) as CreateTaskLabelRequest;
  const name = normalizeLabelName(input.name);
  const color = input.color === undefined ? "gray" : checkLabelColor(input.color);
  const description = normalizeLabelDescription(input.description);
  return db().transaction(async (tx) => {
    // The workspace's row lock makes the count and the name check exact.
    const [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!workspace) throw new TaskError("Workspace not found", 404);
    const [count] = await tx
      .select({ total: sql<number>`count(*)` })
      .from(taskLabels)
      .where(eq(taskLabels.workspaceId, workspaceId));
    if ((count?.total ?? 0) >= TASK_LIMITS.labelsPerWorkspace) {
      throw new TaskError(
        `A workspace can have at most ${TASK_LIMITS.labelsPerWorkspace} labels. Delete one you no longer use first.`,
        409
      );
    }
    await checkLabelNameFree(tx, workspaceId, name);
    const now = new Date();
    const [row] = await tx
      .insert(taskLabels)
      .values({ workspaceId, name, color, description, createdAt: now, updatedAt: now })
      .returning();
    return toTaskLabel(row);
  });
}

/** Rename, recolor or describe a label. `null` if it doesn't exist. */
export async function updateTaskLabel(
  id: string,
  body: unknown,
  workspaceId: string
): Promise<TaskLabel | null> {
  if (!isUuid(id)) return null;
  const input = asObject(body) as UpdateTaskLabelRequest;
  if (input.name === undefined && input.color === undefined && input.description === undefined) {
    throw new TaskError("Provide `name`, `color` or `description`", 400);
  }
  const name = input.name === undefined ? undefined : normalizeLabelName(input.name);
  const color = input.color === undefined ? undefined : checkLabelColor(input.color);
  const description =
    input.description === undefined ? undefined : normalizeLabelDescription(input.description);
  return db().transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(taskLabels)
      .where(and(eq(taskLabels.id, id), eq(taskLabels.workspaceId, workspaceId)));
    if (!current) return null;
    const patch: Partial<typeof taskLabels.$inferInsert> = {};
    if (name !== undefined && name !== current.name) {
      // Changing only the case of a name keeps it the same label.
      if (name.toLowerCase() !== current.name.toLowerCase()) {
        await checkLabelNameFree(tx, workspaceId, name);
      }
      patch.name = name;
    }
    if (color !== undefined && color !== current.color) patch.color = color;
    if (description !== undefined && description !== current.description) {
      patch.description = description;
    }
    if (!Object.keys(patch).length) return toTaskLabel(current);
    const [row] = await tx
      .update(taskLabels)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(taskLabels.id, id))
      .returning();
    return toTaskLabel(row);
  });
}

/**
 * Delete a label and take it off every task that has it, archived ones too.
 * The tasks get no activity entry and keep their `updatedAt`: the label went
 * away, nobody changed the task. Returns how many tasks had it, or `null` if
 * the label doesn't exist.
 */
export async function deleteTaskLabel(id: string, workspaceId: string): Promise<number | null> {
  if (!isUuid(id)) return null;
  return db().transaction(async (tx) => {
    const deleted = await tx
      .delete(taskLabels)
      .where(and(eq(taskLabels.id, id), eq(taskLabels.workspaceId, workspaceId)))
      .returning({ id: taskLabels.id });
    if (!deleted.length) return null;
    const changed = await tx
      .update(tasks)
      .set({ labelIds: sql`(select json_group_array(value) from json_each(${tasks.labelIds}) where value <> ${id})` })
      .where(and(eq(tasks.workspaceId, workspaceId), jsonIncludes(tasks.labelIds, id)))
      .returning({ id: tasks.id });
    return changed.length;
  });
}

/** The names of the labels `ids` name, in that order; ids of labels that are gone are skipped. */
export async function taskLabelNames(
  tx: Tx,
  ids: readonly string[],
  workspaceId: string
): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await tx
    .select({ id: taskLabels.id, name: taskLabels.name })
    .from(taskLabels)
    .where(and(eq(taskLabels.workspaceId, workspaceId), inArray(taskLabels.id, [...ids])));
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return ids.flatMap((id) => names.get(id) ?? []);
}

/**
 * The labels `refs` name, each by id or by name (ignoring case), in the
 * workspace. For the agents' tools, which take names. Throws a `TaskError`
 * listing the workspace's labels when one doesn't exist.
 */
export async function resolveLabelRefs(
  tx: Tx,
  refs: readonly string[],
  workspaceId: string
): Promise<TaskLabel[]> {
  if (!refs.length) return [];
  const labels = await listTaskLabels(workspaceId, tx);
  const found: TaskLabel[] = [];
  const missing: string[] = [];
  for (const raw of refs) {
    const ref = raw.trim();
    const label =
      labels.find((l) => l.id === ref) ??
      labels.find((l) => l.name.toLowerCase() === ref.toLowerCase());
    if (!label) missing.push(ref);
    else if (!found.some((l) => l.id === label.id)) found.push(label);
  }
  if (missing.length) {
    const known = labels.length
      ? `Labels in this workspace: ${labels.map((l) => l.name).join(", ")}.`
      : "This workspace has no labels yet; people create them on the tasks board.";
    throw new TaskError(
      `No label ${missing.map((name) => `"${name}"`).join(", ")} in this workspace. ${known}`,
      400
    );
  }
  return found;
}

/**
 * What a label edit does to a task: its next labels, and the activity entry
 * that records it. `set` replaces the labels, then `add` and `remove` apply.
 * `null` when the task ends with the labels it has (the order kept). Labels
 * the task gains are checked to belong to the workspace and locked.
 */
async function labelsChange(
  tx: Tx,
  current: TaskRow,
  edit: { set?: string[]; add: string[]; remove: string[] },
  workspaceId: string
): Promise<{ labelIds: string[]; change: Extract<NewActivity, { kind: "labels" }> } | null> {
  let next = edit.set ?? [...current.labelIds];
  for (const id of edit.add) if (!next.includes(id)) next.push(id);
  next = next.filter((id) => !edit.remove.includes(id));
  const added = next.filter((id) => !current.labelIds.includes(id));
  const removed = current.labelIds.filter((id) => !next.includes(id));
  if (!added.length && !removed.length) return null;
  if (next.length > TASK_LIMITS.labelsPerTask) {
    throw new TaskError(`A task can have at most ${TASK_LIMITS.labelsPerTask} labels`, 400);
  }
  // Labels kept stay where they were; new ones go after them.
  const labelIds = [...current.labelIds.filter((id) => next.includes(id)), ...added];
  const addedRows = await lockLabels(tx, added, workspaceId);
  const removedRows = removed.length
    ? await tx
        .select()
        .from(taskLabels)
        .where(and(eq(taskLabels.workspaceId, workspaceId), inArray(taskLabels.id, removed)))
    : [];
  const byId = new Map(removedRows.map((row) => [row.id, row]));
  return {
    labelIds,
    change: {
      kind: "labels",
      added: addedRows.map(labelRef),
      removed: removed.flatMap((id) => {
        const row = byId.get(id);
        return row ? [labelRef(row)] : [];
      }),
    },
  };
}

/**
 * Read and lock (`for share`) the labels `ids` name, in that order, checking
 * they belong to the workspace. Holding them until the task is written keeps
 * a concurrent delete from leaving the task with a label that's gone.
 */
async function lockLabels(tx: Tx, ids: string[], workspaceId: string): Promise<TaskLabelRow[]> {
  if (!ids.length) return [];
  const rows = await tx
    .select()
    .from(taskLabels)
    .where(and(eq(taskLabels.workspaceId, workspaceId), inArray(taskLabels.id, ids)));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const missing = ids.find((id) => !byId.has(id));
  if (missing) throw new TaskError(`No label ${missing} in this workspace`, 400);
  return ids.map((id) => byId.get(id)!);
}

async function checkLabelNameFree(tx: Tx, workspaceId: string, name: string) {
  const [taken] = await tx
    .select({ name: taskLabels.name })
    .from(taskLabels)
    .where(
      and(
        eq(taskLabels.workspaceId, workspaceId),
        eq(sql`lower(${taskLabels.name})`, name.toLowerCase())
      )
    );
  if (taken) throw new TaskError(`There is already a label named "${taken.name}"`, 409);
}

/** A list of label ids: strings that are UUIDs, without repeats. */
function checkLabelIds(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) {
    throw new TaskError(`\`${field}\` must be an array of label ids`, 400);
  }
  const ids = [...new Set(value as string[])];
  const bad = ids.find((id) => !isUuid(id));
  if (bad !== undefined) throw new TaskError(`No label ${bad} in this workspace`, 400);
  return ids;
}

function checkLabelColor(value: unknown) {
  if (!isTaskLabelColor(value)) {
    throw new TaskError(`\`color\` must be one of: ${TASK_LABEL_COLORS.join(", ")}`, 400);
  }
  return value;
}

function normalizeLabelName(value: unknown): string {
  if (typeof value !== "string") throw new TaskError("`name` must be a string", 400);
  // Names are single-line tags: collapse whitespace, as titles do.
  const name = value.replaceAll("\u0000", "").replace(/\s+/g, " ").trim();
  if (!name) throw new TaskError("`name` must not be empty", 400);
  if (name.length > TASK_LIMITS.labelName) {
    throw new TaskError(`\`name\` must be at most ${TASK_LIMITS.labelName} characters`, 400);
  }
  return name;
}

function normalizeLabelDescription(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new TaskError("`description` must be a string", 400);
  const description = value.replaceAll("\u0000", "").replace(/\s+/g, " ").trim();
  if (description.length > TASK_LIMITS.labelDescription) {
    throw new TaskError(
      `\`description\` must be at most ${TASK_LIMITS.labelDescription} characters`,
      400
    );
  }
  return description;
}

/** A member as an activity entry names them; `null` when the account is gone. */
async function userRef(tx: Tx, id: string): Promise<TaskAssigneeRef | null> {
  const [user] = await tx
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, id));
  return user ? { id: user.id, name: memberName(user) } : null;
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new TaskError("Invalid JSON body", 400);
  }
  return body as Record<string, unknown>;
}

function checkStatus(value: unknown) {
  if (!isTaskStatus(value)) {
    throw new TaskError(`\`status\` must be one of: ${TASK_STATUSES.join(", ")}`, 400);
  }
  return value;
}

function checkPriority(value: unknown) {
  if (!isTaskPriority(value)) {
    throw new TaskError(`\`priority\` must be one of: ${TASK_PRIORITIES.join(", ")}`, 400);
  }
  return value;
}

function checkBoolean(value: unknown) {
  if (typeof value !== "boolean") {
    throw new TaskError("`archived` must be true or false", 400);
  }
  return value;
}

/** The task ids to change, keeping only ones that could be ids at all. */
function checkIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) {
    throw new TaskError("`ids` must be an array of task ids", 400);
  }
  return (value as string[]).filter(isUuid);
}

function normalizeTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new TaskError("`title` must be a string", 400);
  }
  // Titles are single-line labels: collapse whitespace, including newlines.
  const title = value.replaceAll("\u0000", "").replace(/\s+/g, " ").trim();
  if (!title) {
    throw new TaskError("`title` must not be empty", 400);
  }
  if (title.length > TASK_LIMITS.title) {
    throw new TaskError(`\`title\` must be at most ${TASK_LIMITS.title} characters`, 400);
  }
  return title;
}

function normalizeDescription(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string") {
    throw new TaskError("`description` must be a string", 400);
  }
  const description = value.replaceAll("\u0000", "").trim();
  if (description.length > TASK_LIMITS.description) {
    throw new TaskError(
      `\`description\` must be at most ${TASK_LIMITS.description} characters`,
      400
    );
  }
  return description;
}

function normalizeComment(value: unknown): string {
  if (typeof value !== "string") {
    throw new TaskError("`body` must be a string", 400);
  }
  const body = value.replaceAll("\u0000", "").trim();
  if (!body) throw new TaskError("`body` must not be empty", 400);
  if (body.length > TASK_LIMITS.comment) {
    throw new TaskError(`\`body\` must be at most ${TASK_LIMITS.comment} characters`, 400);
  }
  return body;
}
