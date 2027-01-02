// Subagents: spawning, progress mirroring, completion, wakes, retries and
// stopping. A subagent is a child session (`kind = 'subagent'`) plus its run,
// tracked in `subagents`. Delegation is asynchronous: a manager ends its turn
// after spawning, and the backend starts a new manager run once every
// subagent of a batch has finished. A subagent that fails is escalated at
// once instead: the manager is woken without waiting for the rest of its
// batch, and decides whether to run it again (`retry_subagent`, a new run on
// the same session) or to give up on it.
//
// Lock order (see also `runs.ts`): a run row, then its session, then a parent
// session, then `subagents` rows. Rows created in this transaction are exempt.
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import { ATTACHMENTS_DIR, type AssignedFile, type FileAttachment } from "@apex/protocol/files";
import {
  isManagerSessionKind,
  type SessionEvent,
  type Subagent,
  type SubagentReport,
} from "@apex/protocol/sessions";
import type { AssignedAgent } from "@apex/protocol/runner";

import { db, isUuid, type Tx } from "./db/index.ts";
import {
  ACTIVE_RUN_STATUSES,
  messages,
  queuedMessages,
  repositories,
  runs,
  sessionRepositories,
  sessions,
  subagents,
  type SessionRow,
  type SubagentRow,
  type TaskRow,
  tasks,
} from "./db/schema.ts";
import { agentForReply, firstWorkerAgentFor, workerAgentsForRun } from "./agents-store.ts";
import {
  mergeConflictPrompt,
  type ReportMerge,
  reportMessage,
  reportResult,
  subagentPrompt,
  subagentRetryPrompt,
  workerEnvironment,
} from "./agent-environment.ts";
import {
  appendEvents,
  clearQueuedMessages,
  hasQueuedMessages,
  loadSessionRuns,
  loadSubagents,
  lockSession,
  newMessageId,
  toSubagent,
} from "./sessions-store.ts";
import { writableBy } from "./session-access.ts";
import { sessionRepositoryFor } from "./git-store.ts";
import { deleteStoredFiles } from "./files/store.ts";
import {
  addSubagentActivity,
  startTaskWork,
  resolveTaskRef,
} from "./tasks-store.ts";
import type { ToolContext } from "./platform-tools/types.ts";
import { cancelRun, cancelRunInTx, queueRun } from "./runs.ts";
import { chooseWorkers, type WorkerChoice } from "./workspace-workers.ts";

export const MAX_BATCH_SIZE = 5;
export const MAX_ACTIVE_SUBAGENTS_PER_SESSION = 8;
export const MAX_ACTIVE_SUBAGENTS_PER_WORKSPACE = 20;
export const MAX_AUTO_WAKES = 10;
export const MAX_PROMPT_CHARS = 20_000;
export const MAX_RESULT_CHARS = 20_000;
export const MIRROR_INTERVAL_MS = 2_000;
/** Runs a subagent gets in all: the first, and the retries its manager asks for. */
export const MAX_SUBAGENT_ATTEMPTS = 3;

const WAKE_BATCH_LIMIT = 50;

/** A bad subagent request. `status` is the HTTP status a route should use. */
export class SubagentError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "SubagentError";
  }
}

const activeStatuses = inArray(subagents.status, ACTIVE_RUN_STATUSES);

const isActive = (status: SubagentRow["status"]) => status === "queued" || status === "running";

/** The subagent's task number, when it has a task. */
async function taskNumbers(tx: Tx, ids: (string | null)[]): Promise<Map<string, number>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Map();
  const rows = await tx
    .select({ id: tasks.id, number: tasks.number })
    .from(tasks)
    .where(inArray(tasks.id, wanted));
  return new Map(rows.map((r) => [r.id, r.number]));
}

/** The UI's shape for one row. */
export async function subagentView(tx: Tx, row: SubagentRow): Promise<Subagent> {
  return (await subagentViews(tx, [row]))[0];
}

/** Rows for the UI, with their runs and task numbers in one query each. */
export async function subagentViews(tx: Tx, rows: SubagentRow[]): Promise<Subagent[]> {
  const numbers = await taskNumbers(
    tx,
    rows.map((r) => r.taskId)
  );
  const runsOf = await loadSessionRuns(
    tx,
    rows.map((r) => r.sessionId)
  );
  return rows.map((row) =>
    toSubagent(row, runsOf.get(row.sessionId) ?? [], row.taskId ? (numbers.get(row.taskId) ?? null) : null)
  );
}

type SpawnInput = {
  subagents: {
    agent: string;
    title: string;
    prompt: string;
    task?: number | string;
    /** Paths or ids of the calling run's files (`assignment.files`). */
    files?: string[];
    /** The worker to run it on, by name. */
    worker?: string;
  }[];
};

export type SpawnResult = {
  content: string;
};

/**
 * Spawn one batch of subagents. Everything is validated before anything is
 * written; the child sessions and runs are created in the caller's
 * transaction. Workers claim the child runs like any other queued run.
 */
export async function spawnSubagents(
  tx: Tx,
  ctx: ToolContext,
  input: SpawnInput
): Promise<SpawnResult> {
  if (input.subagents.length > MAX_BATCH_SIZE) {
    throw new SubagentError(`At most ${MAX_BATCH_SIZE} subagents can be started at once.`, 400);
  }
  const parent = await lockCallingSession(tx, ctx);
  await checkActiveLimits(tx, parent.id, ctx.workspaceId, input.subagents.length);

  // Validate every entry before writing anything. Subagents run the session
  // user's worker agents, with their model secrets.
  const resolved = await workerAgentsForRun(
    tx,
    input.subagents.map((entry) => entry.agent),
    { workspaceId: ctx.workspaceId, userId: parent.userId }
  );
  const places = await chooseWorkers(
    tx,
    ctx.workspaceId,
    input.subagents.map((entry) => entry.worker)
  );
  const planned: {
    entry: SpawnInput["subagents"][number];
    agent: AssignedAgent;
    taskId: string | null;
    files: FileAttachment[];
    place: Extract<WorkerChoice, { ok: true }>;
  }[] = [];
  for (const [i, entry] of input.subagents.entries()) {
    const worker = resolved[i];
    if (!worker.ok) throw new SubagentError(worker.error, 400);
    const place = places[i];
    if (!place.ok) throw new SubagentError(place.error, 400);
    const task = entry.task === undefined ? null : await resolveTaskRef(tx, entry.task, ctx.workspaceId);
    const files = resolveSubagentFiles(ctx.run.assignment.files ?? [], entry.files ?? []);
    planned.push({ entry, agent: worker.agent, taskId: task?.id ?? null, files, place });
  }

  const batchId = randomUUID();
  const created: SubagentRow[] = [];

  for (const { entry, agent, taskId, files, place } of planned) {
    // Starting work locks the task and returns it as it now is (in progress).
    // Its assignee stays: agents never own tasks.
    let task: TaskRow | null = null;
    if (taskId) {
      task = (await startTaskWork(tx, taskId, ctx.actor))?.task ?? null;
      if (!task) throw new SubagentError("A task of this batch was deleted. Try again.", 409);
    }
    const title = `${agent.name}: ${entry.title}`.slice(0, 200);
    const [child] = await tx
      .insert(sessions)
      .values({
        workspaceId: ctx.workspaceId,
        userId: parent.userId,
        title,
        kind: "subagent",
        parentSessionId: parent.id,
        agentId: agent.id,
      })
      .returning();
    const prompt = subagentPrompt({
      title: entry.title,
      manager: ctx.agent.name,
      prompt: entry.prompt,
      ...(task && {
        task: {
          number: task.number,
          title: task.title,
          status: task.status,
          description: task.description,
        },
      }),
    });
    const run = await queueRun(tx, {
      session: child,
      prompt,
      events: [
        {
          type: "message-added",
          message: {
            id: newMessageId(),
            role: "user",
            versions: [prompt],
            ...(files.length && { attachments: files }),
          },
        },
      ],
      agent,
      role: "worker",
      trigger: "subagent",
      parentRunId: ctx.run.id,
      environment: workerEnvironment({
        manager: ctx.agent.name,
        ...(task && { task: { number: task.number, title: task.title } }),
      }),
    });

    const [row] = await tx
      .insert(subagents)
      .values({
        workspaceId: ctx.workspaceId,
        parentSessionId: parent.id,
        sessionId: child.id,
        batchId,
        spawnedByRunId: ctx.run.id,
        agentId: agent.id,
        agentName: agent.name,
        title: entry.title,
        prompt: entry.prompt,
        taskId: task?.id ?? null,
        worker: place.worker,
        runId: run.id,
        status: "queued",
        step: "Queued",
        // All inserts in this transaction share the DB timestamp; keep the
        // manager's input order for the panel and reports.
        createdAt: new Date(Date.now() + created.length),
      })
      .returning();
    created.push(row);

    if (task) {
      await addSubagentActivity(
        tx,
        task.id,
        {
          subagentId: row.id,
          sessionId: row.sessionId,
          agent: { id: agent.id, name: agent.name },
          status: "queued",
        },
        ctx.actor
      );
    }
  }

  const views = await subagentViews(tx, created);
  await appendEvents(
    tx,
    parent.id,
    views.map((subagent): SessionEvent => ({ type: "subagent-updated", subagent }))
  );

  return {
    content: JSON.stringify({
      batchId,
      subagents: created.map((row, i) => ({
        id: row.id,
        sessionId: row.sessionId,
        agent: row.agentName,
        title: row.title,
        task: views.find((v) => v.id === row.id)?.task ?? null,
        ...placed(planned[i].place),
      })),
      next: "End your turn now. You will be woken when every subagent of this batch has finished.",
    }),
  };
}

/** Where a subagent runs, for the manager that chose it. Nothing when it didn't. */
const placed = ({ worker, waits }: Extract<WorkerChoice, { ok: true }>) =>
  worker === null ? {} : { worker, ...(waits && { waits }) };

/**
 * Lock the calling manager's session, and check its run may still start
 * subagents: it is the session's active run and nobody asked it to stop.
 */
async function lockCallingSession(tx: Tx, ctx: ToolContext): Promise<SessionRow> {
  const parent = await lockSession(tx, ctx.sessionId);
  // Read the run again now that the session is locked: `ctx.run` is from
  // before, and "Stop all" commits the cancel before it takes this lock.
  const [run] = await tx
    .select({ status: runs.status, cancelRequested: runs.cancelRequested })
    .from(runs)
    .where(eq(runs.id, ctx.run.id));
  if (
    !parent ||
    !isManagerSessionKind(parent.kind) ||
    parent.activeRun?.id !== ctx.run.id ||
    !run ||
    !isActive(run.status) ||
    run.cancelRequested
  ) {
    throw new SubagentError("This run has ended.", 409);
  }
  return parent;
}

/** Refuse `adding` more active subagents beyond the session's or the workspace's cap. */
async function checkActiveLimits(tx: Tx, parentSessionId: string, workspaceId: string, adding: number) {
  const [sessionCount] = await tx
    .select({ n: sql<number>`count(*)` })
    .from(subagents)
    .where(and(eq(subagents.parentSessionId, parentSessionId), activeStatuses));
  if ((sessionCount?.n ?? 0) + adding > MAX_ACTIVE_SUBAGENTS_PER_SESSION) {
    throw new SubagentError(
      `This session already has ${MAX_ACTIVE_SUBAGENTS_PER_SESSION} active subagents. Wait for some to finish.`,
      409
    );
  }
  const [workspaceCount] = await tx
    .select({ n: sql<number>`count(*)` })
    .from(subagents)
    .where(and(eq(subagents.workspaceId, workspaceId), activeStatuses));
  if ((workspaceCount?.n ?? 0) + adding > MAX_ACTIVE_SUBAGENTS_PER_WORKSPACE) {
    throw new SubagentError(
      `This workspace already has ${MAX_ACTIVE_SUBAGENTS_PER_WORKSPACE} active subagents. Wait for some to finish.`,
      409
    );
  }
}

/**
 * Why `retry_subagent` can't run `row` again, in words for the manager, or
 * `null` when it can. Only failures are retried: a cancel was somebody's
 * decision, and a finished subagent has its report.
 */
export function retryBlocker(row: SubagentRow): string | null {
  if (row.status !== "failed") {
    const state =
      row.status === "completed" ? "finished" : row.status === "cancelled" ? "was cancelled" : "is still running";
    return `"${row.title}" ${state}: only a subagent that stopped with an error can be retried.`;
  }
  if (row.spawnedByRunId === null) {
    return "ApexBuild started this subagent to resolve a merge conflict, so it can't be retried: trying the merge again starts a new one.";
  }
  if (row.attempts >= MAX_SUBAGENT_ATTEMPTS) {
    return `It failed all ${row.attempts} of its attempts, the most a subagent gets. Carry on without it, or spawn_subagents with a new assignment if the work is still needed.`;
  }
  return null;
}

type RetryInput = { id: string; note?: string; agent?: string; worker?: string };

/**
 * Run a failed subagent again, as its manager decided once the failure was
 * escalated to it. The new run is on the subagent's own session, so it
 * continues from its transcript and its pushed branch rather than starting
 * over, and the row goes back into its batch: its result is pending again,
 * and the manager is woken when the batch has finished.
 */
export async function retrySubagent(tx: Tx, ctx: ToolContext, input: RetryInput): Promise<string> {
  const unknown = () =>
    new SubagentError("No such subagent in this session. Use list_subagents for the ids.", 404);
  const found = await findSubagent(tx, ctx.sessionId, input.id);
  if (!found) throw unknown();
  // Lock order: the subagent's session, then its parent, then the row.
  const child = await lockSession(tx, found.sessionId);
  const parent = await lockCallingSession(tx, ctx);
  const [row] = await tx
    .select()
    .from(subagents)
    .where(eq(subagents.id, found.id));
  if (!row || !child) throw unknown();
  const blocker = retryBlocker(row);
  if (blocker) throw new SubagentError(blocker, 409);
  if (child.activeRun) throw new SubagentError(`"${row.title}" already has a run in progress.`, 409);
  await checkActiveLimits(tx, parent.id, ctx.workspaceId, 1);

  // The agent as it is configured now: the failed run's snapshot may be
  // what failed (a runtime that is gone, a model that was removed).
  const [worker] = await workerAgentsForRun(tx, [input.agent ?? row.agentId], {
    workspaceId: ctx.workspaceId,
    userId: parent.userId,
  });
  if (!worker.ok) {
    throw new SubagentError(
      input.agent
        ? worker.error
        : `${row.agentName} can't run it again: ${worker.error} Pass \`agent\` to hand it to another worker agent.`,
      400
    );
  }
  const agent = worker.agent;
  // It stays on the worker chosen for it, unless that one can't run it any more.
  const [place] = await chooseWorkers(tx, ctx.workspaceId, [input.worker ?? row.worker ?? undefined]);
  if (!place.ok) {
    throw new SubagentError(
      input.worker ? place.error : `It was to run on a worker you chose. ${place.error} Pass that as \`worker\`.`,
      400
    );
  }

  let task: TaskRow | null = null;
  if (row.taskId) {
    task = (await startTaskWork(tx, row.taskId, ctx.actor))?.task ?? null;
  }
  if (agent.id !== child.agentId) {
    await tx.update(sessions).set({ agentId: agent.id }).where(eq(sessions.id, child.id));
  }

  const attempt = row.attempts + 1;
  const prompt = subagentRetryPrompt({
    manager: ctx.agent.name,
    error: row.error,
    attempt,
    maxAttempts: MAX_SUBAGENT_ATTEMPTS,
    ...(input.note?.trim() && { note: input.note.trim() }),
  });
  const run = await queueRun(tx, {
    session: child,
    prompt,
    events: [
      { type: "message-added", message: { id: newMessageId(), role: "user", versions: [prompt] } },
    ],
    agent,
    role: "worker",
    trigger: "subagent",
    parentRunId: ctx.run.id,
    environment: workerEnvironment({
      manager: ctx.agent.name,
      ...(task && { task: { number: task.number, title: task.title } }),
    }),
  });

  const [next] = await tx
    .update(subagents)
    .set({
      runId: run.id,
      attempts: attempt,
      status: "queued",
      step: "Queued",
      agentId: agent.id,
      agentName: agent.name,
      worker: place.worker,
      model: null,
      runtime: null,
      result: null,
      error: null,
      // Back in its batch: the manager hears of it with the rest.
      delivery: "pending",
      deliveredInRunId: null,
      startedAt: null,
      finishedAt: null,
      mirroredAt: null,
    })
    .where(eq(subagents.id, row.id))
    .returning();

  if (task) {
    await addSubagentActivity(
      tx,
      task.id,
      {
        subagentId: next.id,
        sessionId: next.sessionId,
        agent: { id: agent.id, name: agent.name },
        status: "queued",
      },
      ctx.actor
    );
  }

  const view = await subagentView(tx, next);
  await appendEvents(tx, parent.id, [{ type: "subagent-updated", subagent: view }]);

  return JSON.stringify({
    id: next.id,
    sessionId: next.sessionId,
    agent: next.agentName,
    title: next.title,
    attempt,
    maxAttempts: MAX_SUBAGENT_ATTEMPTS,
    ...placed(place),
    next: "Tell the user in a sentence what you are retrying and why, then end your turn. You are woken when its batch has finished.",
  });
}

/**
 * The files a subagent gets, by path ("attachments/report.pdf", also without
 * the folder) or id, from the files the calling run has. Unknown ones fail the
 * call with the list of valid paths.
 */
export function resolveSubagentFiles(available: AssignedFile[], wanted: string[]): FileAttachment[] {
  const out = new Map<string, FileAttachment>();
  for (const ref of wanted) {
    const clean = ref.trim().replace(/^\.\//, "");
    const file = available.find(
      (f) => f.id === clean || f.path === clean || f.path === `${ATTACHMENTS_DIR}/${clean}`
    );
    if (!file) {
      const paths = available.map((f) => f.path);
      throw new SubagentError(
        paths.length
          ? `"${ref}" isn't one of this conversation's files. The files you can give are: ${paths.join(", ")}. Files you created yourself must be sent with send_file first.`
          : `"${ref}" isn't one of this conversation's files: it has none. Files you created yourself must be sent with send_file first.`,
        400
      );
    }
    const { path: _path, ...attachment } = file;
    out.set(file.id, attachment);
  }
  return [...out.values()];
}

/** What starting a merge-conflict fixer needs. */
export type ConflictFixInput = {
  /** The session whose pull request it is: the subagent's parent. */
  parent: SessionRow;
  repository: { id: string; name: string; branch: string; baseBranch: string };
  /** The pull request, when one exists; null for an automatic merge without one. */
  pullRequest: { number: number; url: string } | null;
  /** The manager agent the worker reports to: the session's last one. */
  manager: string;
};

/**
 * Start the subagent that resolves a pull request's merge conflicts. Unlike
 * `spawnSubagents` no manager run asked for it: a person's Merge click does.
 * The platform still wakes the manager with its report when it finishes, and
 * `adoptConflictFixPush` gives the parent what it pushed.
 */
export async function spawnMergeConflictSubagent(
  tx: Tx,
  input: ConflictFixInput
): Promise<SubagentRow> {
  const workspaceId = input.parent.workspaceId;
  if (!workspaceId) throw new SubagentError("This session has no workspace.", 409);
  const [active] = await tx
    .select({ n: sql<number>`count(*)` })
    .from(subagents)
    .where(and(eq(subagents.parentSessionId, input.parent.id), activeStatuses));
  if ((active?.n ?? 0) >= MAX_ACTIVE_SUBAGENTS_PER_SESSION) {
    throw new SubagentError(
      `This session already has ${MAX_ACTIVE_SUBAGENTS_PER_SESSION} active subagents. Wait for some to finish, then merge again.`,
      409
    );
  }
  const worker = await firstWorkerAgentFor(tx, {
    workspaceId,
    userId: input.parent.userId,
  });
  if (!worker) {
    throw new SubagentError(
      "A subagent can only fix the conflict when this session's user has a worker agent that can run. Add one in Agents, then merge again.",
      409
    );
  }

  const title = input.pullRequest
    ? `Resolve merge conflicts in pull request #${input.pullRequest.number}`
    : `Resolve merge conflicts in ${input.repository.branch}`;
  const [child] = await tx
    .insert(sessions)
    .values({
      workspaceId,
      userId: input.parent.userId,
      title: `${worker.agent.name}: ${title}`.slice(0, 200),
      kind: "subagent",
      parentSessionId: input.parent.id,
      agentId: worker.agent.id,
    })
    .returning();

  // The child works on the pull request's branch, not one of its own: with
  // the row in place, its sandbox clones that branch and checks it out before
  // the agent starts.
  await tx.insert(sessionRepositories).values({
    sessionId: child.id,
    repositoryId: input.repository.id,
    branch: input.repository.branch,
    baseBranch: input.repository.baseBranch,
  });

  const prompt = mergeConflictPrompt({
    repository: input.repository,
    pullRequest: input.pullRequest,
  });
  const run = await queueRun(tx, {
    session: child,
    prompt,
    events: [
      {
        type: "message-added",
        message: { id: newMessageId(), role: "user", versions: [prompt] },
      },
    ],
    agent: worker.agent,
    role: "worker",
    trigger: "subagent",
    environment: workerEnvironment({ manager: input.manager }),
  });

  const [row] = await tx
    .insert(subagents)
    .values({
      workspaceId,
      parentSessionId: input.parent.id,
      sessionId: child.id,
      batchId: randomUUID(),
      // Nobody's tool call: the platform started it.
      spawnedByRunId: null,
      agentId: worker.agent.id,
      agentName: worker.agent.name,
      title,
      prompt,
      runId: run.id,
      status: "queued",
      step: "Queued",
    })
    .returning();

  const view = await subagentView(tx, row);
  await appendEvents(tx, input.parent.id, [{ type: "subagent-updated", subagent: view }]);
  return row;
}

type MirrorUpdate = {
  started: boolean;
  agent?: {
    manager: {
      step: string;
      model: string;
      runtime?: string;
    };
  };
  /** The batch also finishes the run: write the last progress unthrottled. */
  final?: boolean;
};

/**
 * Mirror the child run's progress (step, model, what it used) into the parent's
 * panel. Only `finishSubagentRun` sets a final status: the worker's own
 * "completed" comes before the run is closed and its result stored.
 */
export async function mirrorSubagentProgress(tx: Tx, run: { id: string; trigger: string }, update: MirrorUpdate) {
  if (run.trigger !== "subagent") return;
  const now = new Date();
  // Decide on an unlocked read first: most updates are throttled away, and
  // locking the parent session for them would hold up the manager's run.
  const [found] = await tx.select().from(subagents).where(eq(subagents.runId, run.id));
  if (!found || !mirrorPatch(found, update, now)) return;
  // Parent session before the subagents row.
  await lockSession(tx, found.parentSessionId);
  const [row] = await tx
    .select()
    .from(subagents)
    .where(eq(subagents.id, found.id));
  const patch = row && mirrorPatch(row, update, now);
  if (!patch) return;
  const [next] = await tx.update(subagents).set(patch).where(eq(subagents.id, row.id)).returning();
  const view = await subagentView(tx, next);
  await appendEvents(tx, row.parentSessionId, [{ type: "subagent-updated", subagent: view }], run.id);
}

/** What mirroring `update` would change on `row`, or `null` for nothing. */
function mirrorPatch(row: SubagentRow, update: MirrorUpdate, now: Date) {
  if (!isActive(row.status)) return null;
  const patch: Partial<typeof subagents.$inferInsert> = {};
  if (update.started && row.status === "queued") {
    patch.status = "running";
    patch.startedAt = row.startedAt ?? now;
  }
  const manager = update.agent?.manager;
  if (manager) {
    const due =
      update.final ||
      patch.status !== undefined ||
      !row.mirroredAt ||
      now.getTime() - row.mirroredAt.getTime() >= MIRROR_INTERVAL_MS;
    if (due) {
      patch.step = manager.step;
      patch.model = manager.model;
      patch.runtime = manager.runtime ?? null;
      patch.mirroredAt = now;
    }
  }
  return Object.keys(patch).length ? patch : null;
}

/** Finish the subagent linked to a finished child run. */
export async function finishSubagentRun(
  tx: Tx,
  run: { id: string; sessionId: string; trigger: string },
  status: "completed" | "cancelled" | "failed",
  error?: string
) {
  if (run.trigger !== "subagent") return;
  const [found] = await tx.select().from(subagents).where(eq(subagents.runId, run.id));
  if (!found) return;
  // Parent session before the subagents row.
  await lockSession(tx, found.parentSessionId);
  const [row] = await tx
    .select()
    .from(subagents)
    .where(eq(subagents.id, found.id));
  if (!row) return;

  const reply = (
    await tx
      .select({ versions: messages.versions })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, run.sessionId),
          eq(messages.runId, run.id),
          eq(messages.role, "assistant")
        )
      )
      .orderBy(desc(messages.position))
      .limit(1)
  )[0]?.versions[0];
  const result = reply === undefined ? null : reportResult(reply, MAX_RESULT_CHARS);

  const step = status === "completed" ? "Finished" : status === "failed" ? "Failed" : "Cancelled";
  const [next] = await tx
    .update(subagents)
    .set({
      status,
      error: error ?? null,
      result,
      finishedAt: new Date(),
      step,
    })
    .where(eq(subagents.id, row.id))
    .returning();

  if (row.taskId) {
    await addSubagentActivity(
      tx,
      row.taskId,
      {
        subagentId: row.id,
        sessionId: row.sessionId,
        agent: { id: row.agentId, name: row.agentName },
        status,
      },
      { kind: "agent", agent: { id: row.agentId, name: row.agentName }, runId: run.id, sessionId: row.sessionId }
    );
  }

  const view = await subagentView(tx, next);
  await appendEvents(tx, row.parentSessionId, [{ type: "subagent-updated", subagent: view }], run.id);
  await adoptConflictFixPush(tx, next);
  // A delegated subagent's finished work lands on its manager's branch. The manager's wake waits for those merges.
  if (status === "completed" && next.spawnedByRunId !== null) {
    const { queueAutoMergeForSession } = await import("./pull-requests.ts");
    await queueAutoMergeForSession(tx, next.sessionId, next.workspaceId);
  }
}

/** Whether subagents of the session are queued or running. */
export async function hasActiveSubagents(tx: Tx, parentSessionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: subagents.id })
    .from(subagents)
    .where(and(eq(subagents.parentSessionId, parentSessionId), activeStatuses))
    .limit(1);
  return !!row;
}

/**
 * Whether branches of the session's subagents are still on their way into
 * its branches: queued, merging, or a fixer resolving a conflict. Reports
 * wait for them, so the manager is woken onto the merged branch.
 */
export async function mergesIntoSessionInFlight(tx: Tx, parentSessionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ sessionId: sessionRepositories.sessionId })
    .from(sessionRepositories)
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .where(
      and(
        eq(sessions.parentSessionId, parentSessionId),
        inArray(sessionRepositories.autoMergeState, MERGES_IN_FLIGHT)
      )
    )
    .limit(1);
  return !!row;
}

const MERGES_IN_FLIGHT: ("pending" | "merging" | "conflict")[] = ["pending", "merging", "conflict"];

/**
 * A conflict-fixing subagent pushed the session's branch: what it pushed is
 * the parent's now (the push a merge would use), and the pull
 * request's mergeable state is unknown until GitHub reads it again.
 * `appendEvents` has already locked the parent session here.
 */
async function adoptConflictFixPush(tx: Tx, row: SubagentRow) {
  const [target] = await tx
    .select({
      sessionId: sessionRepositories.sessionId,
      repositoryId: sessionRepositories.repositoryId,
      branch: sessionRepositories.branch,
      state: sessionRepositories.autoMergeState,
    })
    .from(sessionRepositories)
    .where(eq(sessionRepositories.conflictSubagentId, row.id));
  if (!target) return;

  // The child only ever pushed the branch it was given; anything else (it
  // checked out another branch) isn't the session's to adopt.
  const [child] = await tx
    .select({ pushedSha: sessionRepositories.pushedSha, branch: sessionRepositories.branch })
    .from(sessionRepositories)
    .where(
      and(
        eq(sessionRepositories.sessionId, row.sessionId),
        eq(sessionRepositories.repositoryId, target.repositoryId)
      )
    );
  const pushed = child?.branch === target.branch ? child.pushedSha : null;
  // A merger that finished the merge itself (finish_merge)
  // already wrote the result: its claim ends, nothing is queued again.
  const finished = target.state === "merged" || target.state === "blocked";

  await tx
    .update(sessionRepositories)
    .set({
      conflictSubagentId: null,
      mergeClaimSessionId: null,
      mergeClaimAgent: null,
      mergeClaimAt: null,
      pullRequestMergeable: null,
      ...(!finished && {
        // The merge can be tried again with what the fixer pushed.
        autoMergeState: null,
        autoMergeSha: null,
        autoMergeError: null,
      }),
      autoMergeAt: new Date(),
      ...(pushed && { pushedSha: pushed }),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(sessionRepositories.sessionId, target.sessionId),
        eq(sessionRepositories.repositoryId, target.repositoryId)
      )
    );

  if (!finished) {
    // With automatic merging on, the fixer's push is merged without waiting
    // for a person. Dynamic import: pull-requests.ts
    // imports this module.
    const { queueAutoMergeForSession } = await import("./pull-requests.ts");
    await queueAutoMergeForSession(tx, target.sessionId, row.workspaceId);
  }

  const repository = await sessionRepositoryFor(
    tx,
    target.sessionId,
    row.workspaceId,
    target.repositoryId
  );
  if (repository) {
    await appendEvents(tx, target.sessionId, [{ type: "repository-updated", repository }]);
  }
}

/**
 * The results ready for the manager, when no subagent's branch is still
 * being merged into the session's: every pending row of a batch with no
 * active member, and a failed row at once, without waiting for the rest of
 * its batch, so the manager can decide early whether to retry it.
 * `stillRunning` counts the active members of the batches covered.
 */
async function readyBatches(
  tx: Tx,
  parentSessionId: string,
  lock: boolean
): Promise<{ ready: SubagentRow[]; stillRunning: number }> {
  if (await mergesIntoSessionInFlight(tx, parentSessionId)) return { ready: [], stillRunning: 0 };
  const query = tx
    .select()
    .from(subagents)
    .where(eq(subagents.parentSessionId, parentSessionId))
    .orderBy(asc(subagents.createdAt), asc(subagents.id));
  const rows = lock ? await query : await query;
  const batches = new Map<string, SubagentRow[]>();
  for (const row of rows) {
    const list = batches.get(row.batchId) ?? [];
    list.push(row);
    batches.set(row.batchId, list);
  }
  const ready: SubagentRow[] = [];
  let stillRunning = 0;
  for (const list of batches.values()) {
    const active = list.filter((r) => isActive(r.status)).length;
    const rows = list.filter(
      (r) => r.delivery === "pending" && (active === 0 || r.status === "failed")
    );
    if (!rows.length) continue;
    ready.push(...rows);
    stillRunning += active;
  }
  return { ready, stillRunning };
}

/** Build the report and its message for a set of ready subagent rows. */
async function buildReport(
  tx: Tx,
  rows: SubagentRow[],
  opts: { continued: boolean; note?: string; stillRunning: number }
): Promise<{ text: string; report: SubagentReport; event: SessionEvent }> {
  const numbers = await taskNumbers(
    tx,
    rows.map((r) => r.taskId)
  );
  const batchIds = [...new Set(rows.map((r) => r.batchId))];
  const sent = await sentFiles(
    tx,
    rows.map((r) => r.sessionId)
  );
  // Conflict fixers' pushes belong to the branch they fixed, not merges of their own.
  const merges = await branchMerges(
    tx,
    rows.filter((r) => r.spawnedByRunId !== null).map((r) => r.sessionId)
  );
  const entries = rows.map((row) => ({
    id: row.id,
    agentName: row.agentName,
    title: row.title,
    status: row.status,
    ...(row.error && { error: row.error }),
    result: row.result,
    ...(row.taskId && numbers.has(row.taskId) && { taskNumber: numbers.get(row.taskId) }),
    files: (sent.get(row.sessionId) ?? []).map((f) => f.name),
    merges: merges.get(row.sessionId) ?? [],
    ...(row.status === "failed" && {
      attempts: row.attempts,
      maxAttempts: MAX_SUBAGENT_ATTEMPTS,
      retryable: retryBlocker(row) === null,
    }),
  }));
  const attachments = rows.flatMap((row) => sent.get(row.sessionId) ?? []);
  const text = reportMessage(entries, batchIds.length, { stillRunning: opts.stillRunning });
  const report: SubagentReport = {
    batchIds,
    subagents: entries.map(({ id, agentName, title, status, error }) => ({
      id,
      sessionId: rows.find((r) => r.id === id)!.sessionId,
      agentName,
      title,
      status,
      ...(error && { error }),
    })),
    continued: opts.continued,
    ...(opts.note && { note: opts.note }),
    ...(opts.stillRunning > 0 && { stillRunning: opts.stillRunning }),
  };
  const event: SessionEvent = {
    type: "message-added",
    message: {
      id: newMessageId(),
      role: "user",
      versions: [text],
      kind: "subagent-report",
      report,
      ...(attachments.length && { attachments }),
    },
  };
  return { text, report, event };
}

/** What became of each subagent's pushed branches, by session, for its report. */
async function branchMerges(tx: Tx, sessionIds: string[]): Promise<Map<string, ReportMerge[]>> {
  const out = new Map<string, ReportMerge[]>();
  if (!sessionIds.length) return out;
  const rows = await tx
    .select({
      sessionId: sessionRepositories.sessionId,
      repository: repositories.name,
      branch: sessionRepositories.branch,
      state: sessionRepositories.autoMergeState,
      into: sessionRepositories.autoMergeInto,
      sha: sessionRepositories.autoMergeSha,
      error: sessionRepositories.autoMergeError,
    })
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .where(
      and(
        inArray(sessionRepositories.sessionId, sessionIds),
        isNotNull(sessionRepositories.pushedSha)
      )
    )
    .orderBy(asc(repositories.name));
  for (const row of rows) {
    const list = out.get(row.sessionId) ?? [];
    list.push({
      repository: row.repository,
      branch: row.branch,
      state: row.state,
      into: row.into,
      sha: row.sha,
      error: row.error,
    });
    out.set(row.sessionId, list);
  }
  return out;
}

/** The files each subagent sent (on its session's assistant messages), in order, by session. */
async function sentFiles(tx: Tx, sessionIds: string[]): Promise<Map<string, FileAttachment[]>> {
  const out = new Map<string, FileAttachment[]>();
  if (!sessionIds.length) return out;
  const rows = await tx
    .select({ sessionId: messages.sessionId, attachments: messages.attachments })
    .from(messages)
    .where(
      and(
        inArray(messages.sessionId, sessionIds),
        eq(messages.role, "assistant"),
        isNotNull(messages.attachments)
      )
    )
    .orderBy(asc(messages.position));
  for (const row of rows) {
    const list = out.get(row.sessionId) ?? [];
    for (const file of row.attachments ?? []) {
      if (!list.some((f) => f.id === file.id)) list.push(file);
    }
    out.set(row.sessionId, list);
  }
  return out;
}

/**
 * A user turn delivers any finished, undelivered batches first, with the
 * report message before the user's own message.
 */
export async function prepareReportDelivery(tx: Tx, session: SessionRow) {
  if (!isManagerSessionKind(session.kind)) return { events: [] as SessionEvent[], ids: [] as string[] };
  const { ready: rows, stillRunning } = await readyBatches(tx, session.id, false);
  if (!rows.length) return { events: [] as SessionEvent[], ids: [] as string[] };
  const { event } = await buildReport(tx, rows, { continued: true, stillRunning });
  return { events: [event], ids: rows.map((r) => r.id) };
}

/** A session the platform may continue by itself now, or null. */
export async function wakeableSession(
  tx: Tx,
  sessionId: string
): Promise<(SessionRow & { workspaceId: string }) | null> {
  // Another wake may be on its way.
  const [session] = await tx.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!session || !isManagerSessionKind(session.kind) || session.activeRun) return null;
  const { workspaceId } = session;
  if (!workspaceId) return null;
  // Archived sessions don't silently start runs; what they would hear waits
  // until the session is restored.
  if (session.archivedAt) return null;
  // A message the person queued goes first; the turn it starts delivers the
  // reports, or the wake follows it.
  if (await hasQueuedMessages(tx, session.id)) return null;
  return { ...session, workspaceId };
}

/**
 * Give a session's manager a message from the platform and start its run. When
 * it can't start (too many continuations without a person, no manager), the
 * message is only added, with a note that says why. Returns the run, if any.
 */
export async function continueSession(
  tx: Tx,
  session: SessionRow & { workspaceId: string },
  build: (outcome: {
    continued: boolean;
    note?: string;
  }) => Promise<{ text: string; event: SessionEvent }> | { text: string; event: SessionEvent }
): Promise<{ id: string } | null> {
  let note: string | undefined;
  const manager =
    session.autoWakes >= MAX_AUTO_WAKES
      ? undefined
      : await agentForReply(tx, undefined, session);
  if (session.autoWakes >= MAX_AUTO_WAKES) {
    note = `Paused after ${MAX_AUTO_WAKES} automatic continuations. Reply to continue.`;
  } else if (!manager?.ok) {
    note = manager?.error ?? "No manager agent can run.";
  }

  const { text, event } = await build({ continued: !!manager?.ok, ...(note && { note }) });
  if (!manager?.ok) {
    await appendEvents(tx, session.id, [event]);
    return null;
  }
  const run = await queueRun(tx, {
    session,
    prompt: text,
    events: [event],
    agent: manager.agent,
    role: "manager",
    trigger: "wake",
  });
  await tx
    .update(sessions)
    .set({ autoWakes: sql`${sessions.autoWakes} + 1` })
    .where(eq(sessions.id, session.id));
  return run;
}

/** Wake a session whose finished batches are still pending. Safe to race. */
export async function wakeSession(parentSessionId: string): Promise<void> {
  await db().transaction(async (tx) => {
    const session = await wakeableSession(tx, parentSessionId);
    if (!session) return null;

    const { ready: rows, stillRunning } = await readyBatches(tx, session.id, true);
    if (!rows.length) return null;

    let paused: string | undefined;
    const run = await continueSession(tx, session, (outcome) => {
      paused = outcome.note;
      return buildReport(tx, rows, { ...outcome, stillRunning });
    });
    await tx
      .update(subagents)
      .set({ delivery: "delivered", deliveredInRunId: run?.id ?? null })
      .where(inArray(subagents.id, rows.map((r) => r.id)));
    if (!run && stillRunning === 0) {
      // No manager turn follows to finish the work, so the merged branch
      // goes on to the default branch now when the workspace has that on.
      // Not while subagents still run: their work isn't in it yet.
      const { queueAutoMergeForSession } = await import("./pull-requests.ts");
      await queueAutoMergeForSession(tx, session.id, session.workspaceId);
    }
    if (!run && session.kind === "workflow") {
      // Nobody is there to reply, so its node can't wait for it.
      const { settleWorkflowSession } = await import("./workflow-runs.ts");
      await settleWorkflowSession(tx, session.id, paused);
    }
    return run;
  });
}

/** Reconcile finished batches that nobody has woken yet. Called by the sweeper. */
export async function reconcileWakes() {
  const rows = await db()
    .selectDistinct({ parentSessionId: subagents.parentSessionId })
    .from(subagents)
    .innerJoin(sessions, eq(sessions.id, subagents.parentSessionId))
    .where(
      and(
        eq(subagents.delivery, "pending"),
        isNull(sessions.activeRun),
        isNull(sessions.archivedAt),
        // A message the person queued runs first.
        sql`not exists (
          select 1 from ${queuedMessages} q
          where q.session_id = ${sessions.id}
        )`,
        // A finished batch, or a failure, which is escalated without waiting
        // for the rest of its batch (`readyBatches`).
        sql`(${subagents.status} = 'failed' or not exists (
          select 1 from ${subagents} o
          where o.batch_id = ${subagents.batchId}
            and o.status in ('queued', 'running')
        ))`,
        // Subagent branches still being merged into the manager's: the wake
        // follows the merges (`mergesIntoSessionInFlight`).
        sql`not exists (
          select 1 from ${sessionRepositories} sr
          join ${sessions} c on c.id = sr.session_id
          where c.parent_session_id = ${subagents.parentSessionId}
            and sr.auto_merge_state in ('pending', 'merging', 'conflict')
        )`
      )
    )
    .limit(WAKE_BATCH_LIMIT);
  for (const { parentSessionId } of rows) {
    await wakeSession(parentSessionId).catch((err) => {
      console.error(`[subagents] Waking ${parentSessionId} failed:`, err);
    });
  }
}

/** Resolve a subagent of a session, or `null`. */
export async function findSubagent(
  tx: Tx,
  sessionId: string,
  subagentId: string
): Promise<SubagentRow | null> {
  // Models often pass a title instead of the id.
  if (!isUuid(subagentId)) return null;
  const [row] = await tx
    .select()
    .from(subagents)
    .where(and(eq(subagents.id, subagentId), eq(subagents.parentSessionId, sessionId)));
  return row ?? null;
}

/** The session's subagents, optionally filtered for `list_subagents`. */
export async function listSubagentsFor(
  tx: Tx,
  sessionId: string,
  filter: "active" | "finished" | "all" = "all"
): Promise<{ row: SubagentRow; taskNumber: number | null; place: SubagentPlace }[]> {
  const rows = await loadSubagents(tx, sessionId);
  const filtered = rows.filter((row) => {
    if (filter === "all") return true;
    const active = row.status === "queued" || row.status === "running";
    return filter === "active" ? active : !active;
  });
  const numbers = await taskNumbers(
    tx,
    filtered.map((r) => r.taskId)
  );
  const places = await subagentPlaces(tx, filtered);
  return filtered.map((row) => ({
    row,
    taskNumber: row.taskId ? (numbers.get(row.taskId) ?? null) : null,
    place: places.get(row.id)!,
  }));
}

/** Where a subagent's last run is, for its manager. */
export type SubagentPlace = {
  /** The worker that has or had it. Until one takes it, the one chosen for it; null when any may. */
  worker: string | null;
  /** Why no worker has taken it yet, once that is known. */
  waiting?: string;
};

/** By the subagent's id. */
export async function subagentPlaces(tx: Tx, rows: SubagentRow[]): Promise<Map<string, SubagentPlace>> {
  if (!rows.length) return new Map();
  const found = await tx
    .select({ id: runs.id, workerId: runs.workerId, activeRun: sessions.activeRun })
    .from(runs)
    .innerJoin(sessions, eq(sessions.id, runs.sessionId))
    .where(inArray(runs.id, rows.map((row) => row.runId)));
  return new Map(
    rows.map((row) => {
      const run = found.find(({ id }) => id === row.runId);
      const waiting = run?.activeRun?.id === row.runId ? run.activeRun.waiting : undefined;
      return [row.id, { worker: run?.workerId ?? row.worker, ...(waiting && { waiting }) }];
    })
  );
}

/**
 * "Stop all": cancel the manager run and every active subagent, and suppress
 * everything still pending. No wake follows.
 *
 * The manager run is cancelled first: from then on `spawn_subagents` refuses
 * to start more (it re-reads the flag under the session lock). A spawn that
 * got the lock earlier commits before the second step gets it, so the list
 * taken there is complete.
 */
export async function stopSession(
  sessionId: string,
  workspaceId: string | null,
  userId: string
): Promise<boolean> {
  if (!isUuid(sessionId)) return false;
  const [session] = await db()
    .select()
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), writableBy(userId)));
  if (!session || session.workspaceId !== workspaceId) return false;
  // A director session has no queue and no subagents, only its run.
  if (!isManagerSessionKind(session.kind) && session.kind !== "director") return false;
  await stopSessionWork(sessionId, workspaceId);
  return true;
}

/** What "Stop all" does, for a caller that checked who asks: a cancelled workflow stops its nodes' sessions. */
export async function stopSessionWork(sessionId: string, workspaceId: string | null): Promise<void> {
  // Messages the person queued behind the run go too: "Stop all" stops the
  // session, and the cancellation below would otherwise start the next one. Their files follow once the rows are gone.
  const { droppedFiles, firstRun } = await db().transaction(async (tx) => {
    const locked = await lockSession(tx, sessionId);
    return {
      droppedFiles: locked ? await clearQueuedMessages(tx, locked) : [],
      firstRun: locked?.activeRun?.id,
    };
  });
  if (droppedFiles.length) await deleteStoredFiles(droppedFiles);

  if (firstRun) await cancelRun(firstRun, workspaceId).catch(() => null);
  const { active, activeRun } = await db().transaction(async (tx) => {
    const locked = await lockSession(tx, sessionId);
    await tx
      .update(subagents)
      .set({ delivery: "suppressed" })
      .where(and(eq(subagents.parentSessionId, sessionId), eq(subagents.delivery, "pending")));
    const active = await tx
      .select({ runId: subagents.runId })
      .from(subagents)
      .where(and(eq(subagents.parentSessionId, sessionId), activeStatuses));
    if (locked?.kind === "workflow") {
      const { cancelNodeOfSession } = await import("./workflow-runs.ts");
      await cancelNodeOfSession(tx, sessionId);
    }
    return { active, activeRun: locked?.activeRun?.id ?? null };
  });
  // Runs are locked before sessions, so these cancels run outside that lock.
  // A wake run that started in between is stopped too.
  const toCancel = active.map((r) => r.runId);
  if (activeRun && activeRun !== firstRun) toCancel.push(activeRun);
  for (const runId of toCancel) {
    await cancelRun(runId, workspaceId).catch(() => null);
  }
}

/** Cancel one subagent of a session. Returns its title, or `null` if unknown. */
export async function cancelSubagent(
  sessionId: string,
  subagentId: string,
  workspaceId: string,
  userId: string
): Promise<string | null> {
  if (!isUuid(sessionId) || !isUuid(subagentId)) return null;
  const [session] = await db()
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.workspaceId, workspaceId),
        writableBy(userId)
      )
    );
  if (!session) return null;
  return db().transaction((tx) => cancelSubagentInTx(tx, sessionId, subagentId, workspaceId));
}

/**
 * `cancelSubagent` as part of `tx`, which must not hold a session lock yet:
 * cancelling locks the child run first.
 */
export async function cancelSubagentInTx(
  tx: Tx,
  sessionId: string,
  subagentId: string,
  workspaceId: string
): Promise<string | null> {
  const row = await findSubagent(tx, sessionId, subagentId);
  if (!row || row.workspaceId !== workspaceId) return null;
  await cancelRunInTx(tx, row.runId, workspaceId);
  return row.title;
}

