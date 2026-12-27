// Task sessions: the conversation of a manager working
// on a task of the board. Like a subagent's or a workflow node's transcript it
// isn't on anyone's sidebar; unlike them it is a full manager conversation
// (platform tools, subagents, wake-ups, branches) that every member of the
// workspace follows and writes in from the task's page.
//
// A task has at most one session (`sessions_task_idx`). Tasks are assigned to
// members, and only the assignee starts a manager on
// one: assigning a task to yourself, or pressing Start on its page, queues a
// run of one of your managers there, with your model secrets, whose prompt is
// the task's brief, a platform-written `task-assignment` message.
//
// Lock order: the task's session before the task, the order `spawn_subagents`
// in that session uses (it locks its session, then assigns the task).
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import type { RunInfo, SessionEvent } from "@apex/protocol/sessions";
import type {
  AccountTasksResponse,
  Task,
  TaskActivity,
  TaskSession,
  TaskSessionStart,
  TaskSessionState,
} from "@apex/protocol/tasks";

import { db, isUniqueViolation, isUuid, type Tx } from "./db/index.ts";
import {
  type SessionRow,
  sessions,
  subagents,
  taskLabels,
  tasks,
  users,
  workspaceMembers,
  workspaces,
} from "./db/schema.ts";
import { managerForRun } from "./agents-store.ts";
import { taskAssignmentPrompt } from "./agent-environment.ts";
import { queueRun } from "./runs.ts";
import {
  hasPendingSubagents,
  lockSession,
  newMessageId,
  waitingForSubagents,
} from "./sessions-store.ts";
import { prepareReportDelivery } from "./subagents.ts";
import {
  addSessionActivity,
  assignTaskToUser,
  startTaskWork,
  type TaskArchiveFilter,
  taskLabelNames,
  toTask,
  toTaskLabel,
} from "./tasks-store.ts";

/** Longest note a person can add to the brief. */
export const MAX_TASK_NOTE_CHARS = 10_000;
/** Session titles are cut like chat titles. */
const MAX_TITLE_CHARS = 80;

type SessionView = Pick<SessionRow, "id" | "agentId" | "userId" | "activeRun" | "lastRun" | "updatedAt">;

/** Where the task's manager is, for the board and the task page. */
export function toTaskSession(row: SessionView, waiting: boolean): TaskSession {
  const active = row.activeRun;
  const last: RunInfo | null = row.lastRun ?? null;
  let state: TaskSessionState;
  if (active && (active.status === "queued" || active.status === "running")) state = active.status;
  else if (waiting) state = "waiting";
  else if (last && last.status !== "queued" && last.status !== "running") state = last.status;
  else state = "idle";
  return {
    id: row.id,
    agentId: row.agentId,
    userId: row.userId,
    state,
    activeRunId: active?.id ?? null,
    ...(state === "failed" && last?.error && { error: last.error }),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The task's session, or `null` while no manager was started on it. */
export async function taskSessionOf(
  taskId: string,
  workspaceId: string,
  tx?: Tx
): Promise<TaskSession | null> {
  if (!isUuid(taskId)) return null;
  const q = tx ?? db();
  const [row] = await q
    .select()
    .from(sessions)
    .where(
      and(
        eq(sessions.taskId, taskId),
        eq(sessions.workspaceId, workspaceId),
        eq(sessions.kind, "task")
      )
    );
  if (!row) return null;
  const waiting = !row.activeRun && (await hasPendingSubagents(q as Tx, row.id));
  return toTaskSession(row, waiting);
}

const sessionViewColumns = {
  id: sessions.id,
  taskId: sessions.taskId,
  agentId: sessions.agentId,
  userId: sessions.userId,
  activeRun: sessions.activeRun,
  lastRun: sessions.lastRun,
  updatedAt: sessions.updatedAt,
  waiting: waitingForSubagents,
};

/** Task sessions by their task's id. */
function byTask(
  rows: (SessionView & { taskId: string | null; waiting: boolean })[]
): Record<string, TaskSession> {
  const out: Record<string, TaskSession> = {};
  for (const row of rows) {
    if (row.taskId) out[row.taskId] = toTaskSession(row, !!row.waiting);
  }
  return out;
}

/** The sessions of the workspace's tasks, by task id, for the board. */
export async function taskSessionsFor(workspaceId: string): Promise<Record<string, TaskSession>> {
  return byTask(
    await db()
      .select(sessionViewColumns)
      .from(sessions)
      .where(and(eq(sessions.workspaceId, workspaceId), eq(sessions.kind, "task")))
  );
}

/**
 * The tasks assigned to the user in every workspace they can open, by last
 * change, with those workspaces' labels and the tasks' sessions. Three
 * queries on one snapshot, however many workspaces and tasks there are.
 */
export async function listAccountTasks(
  userId: string,
  options: { archived?: TaskArchiveFilter } = {}
): Promise<AccountTasksResponse> {
  const archived = options.archived ?? "exclude";
  return db().transaction(
    async (tx) => {
      const mine = and(
        eq(tasks.assigneeUserId, userId),
        archived === "exclude" ? isNull(tasks.archivedAt) : undefined,
        archived === "only" ? isNotNull(tasks.archivedAt) : undefined
      );
      const isMember = and(
        eq(workspaceMembers.workspaceId, tasks.workspaceId),
        eq(workspaceMembers.userId, userId)
      );
      const rows = await tx
        .select({
          task: tasks,
          workspace: { id: workspaces.id, name: workspaces.name, slug: workspaces.slug },
        })
        .from(tasks)
        .innerJoin(workspaceMembers, isMember)
        .innerJoin(workspaces, eq(workspaces.id, tasks.workspaceId))
        .where(mine)
        .orderBy(desc(tasks.updatedAt), asc(tasks.id));
      const workspaceIds = [...new Set(rows.map((row) => row.workspace.id))];
      const labels = workspaceIds.length
        ? await tx
            .select()
            .from(taskLabels)
            .where(inArray(taskLabels.workspaceId, workspaceIds))
            .orderBy(sql`lower(${taskLabels.name})`, asc(taskLabels.createdAt))
        : [];
      const taskSessions = await tx
        .select(sessionViewColumns)
        .from(tasks)
        .innerJoin(workspaceMembers, isMember)
        .innerJoin(sessions, and(eq(sessions.taskId, tasks.id), eq(sessions.kind, "task")))
        .where(mine);
      return {
        tasks: rows.map(({ task, workspace }) => ({ ...toTask(task), workspace })),
        labels: labels.map((label) => ({ ...toTaskLabel(label), workspaceId: label.workspaceId })),
        sessions: byTask(taskSessions),
      };
    },
    { accessMode: "read only" }
  );
}

/** A start that didn't happen: why, and the HTTP status for the Start route. */
export class TaskSessionError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "TaskSessionError";
  }
}

export type StartTaskSessionInput = {
  taskId: string;
  workspaceId: string;
  /**
   * The member who assigned the task to themselves or pressed Start: the
   * task's assignee (an unassigned task is assigned to them). Their manager
   * runs it, with their model secrets.
   */
  userId: string;
  /** One of their managers; defaults to the session's last one, then their default. */
  agentId?: string;
  /** What the member wrote besides the task. */
  note?: string;
};

/**
 * Start one of the assignee's managers on the task: create the task's session
 * if it has none, then queue a run whose prompt is the task's brief. The task
 * moves to in progress if it was backlog or todo. An unassigned task is
 * assigned to the member starting it first.
 *
 * Returns `busy` (nothing changed) while a run of the session is in progress:
 * one reply at a time, as in a chat. Throws `TaskSessionError` when the task
 * doesn't exist, is assigned to someone else (403), or the member has no
 * manager that can run.
 */
export async function startTaskSession(
  input: StartTaskSessionInput
): Promise<Exclude<TaskSessionStart, { status: "failed" }>> {
  if (!isUuid(input.taskId)) throw new TaskSessionError("Task not found", 404);
  if (input.agentId !== undefined && (typeof input.agentId !== "string" || !isUuid(input.agentId))) {
    throw new TaskSessionError("`agentId` must be the id of one of your manager agents", 400);
  }
  if (input.note !== undefined && typeof input.note !== "string") {
    throw new TaskSessionError("`message` must be a string", 400);
  }
  const note = input.note?.replaceAll("\u0000", "").trim() ?? "";
  if (note.length > MAX_TASK_NOTE_CHARS) {
    throw new TaskSessionError(`\`message\` must be at most ${MAX_TASK_NOTE_CHARS} characters`, 400);
  }
  // Two starts of a task without a session can both insert one; the loser
  // retries and finds the winner's.
  for (let attempt = 0; ; attempt++) {
    try {
      return await db().transaction((tx) => startInTx(tx, { ...input, note }));
    } catch (err) {
      if (attempt === 0 && isUniqueViolation(err)) continue;
      throw err;
    }
  }
}

async function startInTx(
  tx: Tx,
  input: StartTaskSessionInput & { note: string }
): Promise<Exclude<TaskSessionStart, { status: "failed" }>> {
  const { taskId, workspaceId, userId } = input;
  // The session first, then the task.
  const [found] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.taskId, taskId), eq(sessions.workspaceId, workspaceId)));
  let session = found ? await lockSession(tx, found.id) : null;

  const [task] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)));
  if (!task) throw new TaskSessionError("Task not found", 404);
  // Only the assignee starts a manager on a task.
  if (task.assigneeUserId && task.assigneeUserId !== userId) {
    throw new TaskSessionError(
      "Only the task's assignee can start a manager on it. Assign it to yourself first.",
      403
    );
  }

  if (session?.activeRun) {
    return {
      status: "busy",
      session: toTaskSession(session, false),
      message:
        "The task's manager is still working on it. Message it on the task's page, or stop it and start again.",
    };
  }

  // The member's manager asked for, else the session's last one when it is
  // theirs, else their default. `managerForRun` refuses workers and anyone
  // else's agents.
  const manager = await managerForRun(tx, input.agentId, session?.agentId ?? null, {
    workspaceId,
    userId,
  });
  if (!manager.ok) throw new TaskSessionError(manager.error, manager.status);

  const again = !!session;
  const title = `#${task.number} ${task.title}`.slice(0, MAX_TITLE_CHARS);
  if (!session) {
    [session] = await tx
      .insert(sessions)
      .values({
        workspaceId,
        userId,
        title,
        kind: "task",
        taskId: task.id,
        agentId: manager.agent.id,
      })
      .returning();
  } else if (session.userId !== userId) {
    // The session is the assignee's who starts it: its runs use their agents
    // and model secrets, and they hear about it (inbox: review, done, failure).
    await tx.update(sessions).set({ userId }).where(eq(sessions.id, session.id));
    session = { ...session, userId };
  }

  const [member] = await tx
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, userId));
  const by = member ? member.name.trim() || member.email.split("@")[0] : null;
  const prompt = taskAssignmentPrompt({
    task,
    labels: await taskLabelNames(tx, task.labelIds, workspaceId),
    by,
    again,
    ...(input.note && { note: input.note }),
  });

  const events: SessionEvent[] = [];
  // Finished subagents the manager hasn't seen yet come before the brief.
  const delivery = await prepareReportDelivery(tx, session);
  events.push(...delivery.events);
  // The task may have been renamed since the session was named.
  if (session.title !== title) events.push({ type: "session-updated", title });
  events.push({
    type: "message-added",
    message: { id: newMessageId(), role: "user", kind: "task-assignment", versions: [prompt] },
  });
  const run = await queueRun(tx, {
    session,
    prompt,
    events,
    agent: manager.agent,
    role: "manager",
    trigger: "user",
  });
  if (delivery.ids.length) {
    await tx
      .update(subagents)
      .set({ delivery: "delivered", deliveredInRunId: run.id })
      .where(inArray(subagents.id, delivery.ids));
  }
  // A person started this turn: a fresh automatic-continuation budget.
  await tx.update(sessions).set({ autoWakes: 0 }).where(eq(sessions.id, session.id));

  const agent = { id: manager.agent.id, name: manager.agent.name };
  // An unassigned task becomes the member's, as their own doing.
  const assigned = task.assigneeUserId
    ? null
    : await assignTaskToUser(tx, task.id, userId, { kind: "user" });
  // In progress, as the manager's doing, like a subagent's task.
  const moved = await startTaskWork(tx, task.id, {
    kind: "agent",
    agent,
    runId: run.id,
    sessionId: session.id,
  });
  const started = await addSessionActivity(
    tx,
    task.id,
    { sessionId: session.id, agent },
    { kind: "user" }
  );

  const [row] = await tx.select().from(sessions).where(eq(sessions.id, session.id));
  return {
    status: "started",
    session: toTaskSession(row ?? session, false),
    task: toTask(moved?.task ?? assigned?.task ?? task) satisfies Task,
    activity: [
      ...(assigned?.activity ?? []),
      ...(moved?.activity ?? []),
      ...started,
    ] satisfies TaskActivity[],
  };
}

/**
 * After a member's change to a task: when they assigned the task to
 * themselves and the request said `startSession: true`, start their default
 * manager on it. Assigning yourself is no request for an agent on its own (a
 * person may do the work), and assigning someone else never starts anything:
 * only the assignee starts a manager. A start that
 * can't happen is reported, not thrown: the change itself was saved.
 */
export async function startOnAssignment(opts: {
  task: Task;
  /** The request: `startSession` and the `assigneeId` it set. */
  body: unknown;
  /** Whether this change set the assignee (an `assignee` entry, or a new task with one). */
  assigned: boolean;
  workspaceId: string;
  userId: string;
}): Promise<TaskSessionStart | undefined> {
  const body = (opts.body ?? {}) as { startSession?: unknown };
  if (!opts.assigned || body.startSession !== true) return undefined;
  if (opts.task.assigneeId !== opts.userId) return undefined;
  try {
    return await startTaskSession({
      taskId: opts.task.id,
      workspaceId: opts.workspaceId,
      userId: opts.userId,
    });
  } catch (err) {
    if (err instanceof TaskSessionError) return { status: "failed", message: err.message };
    throw err;
  }
}
