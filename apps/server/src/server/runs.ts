// Run manager: the control plane between browsers and runners. Runs live in
// the `runs` table, so any backend instance can serve any request and a run
// outlives a backend restart (a runner that is still alive just carries on).
//
// - Browsers start and cancel runs over HTTP; they watch progress on the
//   session's event log, never on a connection to the sandbox.
// - Runners fetch their assignment, report progress and receive commands
//   through `/api/runner/runs/:id/*`, authenticated with a run-scoped token.
//   Their events are sequenced, deduplicated, and only allowed to touch
//   messages their own run created.
// - Each run holds a lease that runner requests renew. If the runner goes
//   silent (sandbox crashed, network gone), the lease expires and the sweeper
//   closes the run as failed, so no browser waits forever.
// - A run no worker has claimed never fails for it, however long every slot
//   stays busy: it stays queued, and its session says why it waits
//   (`RunInfo.waiting`), until a worker claims it or someone cancels it.
//
// Everything that writes runs in `db().transaction()`, which holds the
// database's only write lock: a row read in it can't change before it ends,
// and no lock order is needed.
import { createHash, timingSafeEqual } from "node:crypto";

import { and, asc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";

import {
  type ChatMessage,
  type ChatRequest,
  type ChatTool,
  isManagerSessionKind,
  isTerminalRunStatus,
  type AgentSession,
  type RunInfo,
  type RunStatus,
  type RunTrigger,
  type SessionEvent,
  type QueuedMessage,
  type StartRunResponse,
} from "@apex/protocol/sessions";
import type { AgentRole } from "@apex/protocol/agents";
import type {
  AssignedAgent,
  PlatformToolSpec,
  RunAssignment,
  RunWorkspaceState,
  RuntimeModelsReport,
  RunnerCommand,
  RunnerEvent,
  RunnerEventsResponse,
  SteeredMessage,
} from "@apex/protocol/runner";
import { isSandboxIsolation, type SandboxIsolation } from "@apex/protocol/dispatch";

import { ago, db, fromNow, isUniqueViolation, isUuid, type Tx } from "./db/index.ts";
import {
  ACTIVE_RUN_STATUSES,
  controlPlane,
  messages,
  modelDiscoveries,
  queuedMessages,
  type RunRow,
  runs,
  type SessionRow,
  sessions,
  subagents,
  type StoredRunAssignment,
  tasks,
  workerInstances,
  workers,
} from "./db/schema.ts";
import { agentForReply } from "./agents-store.ts";
import { isLocalMode } from "./config.ts";
import {
  filesEnvironment,
  isolationEnvironment,
  knowledgeEnvironment,
  MAX_LISTED_ARTICLES,
  directorIsolationEnvironment,
  managerEnvironment,
  mergesEnvironment,
  repositoriesEnvironment,
  taskManagerEnvironment,
} from "./agent-environment.ts";
import {
  assignFiles,
  claimUploads,
  countHistoryFiles,
  deleteStoredFiles,
  FileError,
  markAttached,
  runFile,
  sweepUnattachedFiles,
  toAttachment,
} from "./files/store.ts";
import { loadGitAssignment } from "./git-store.ts";
import { builtinArticles } from "./knowledge/builtin.ts";
import { workspaceArticleTitles } from "./knowledge/store.ts";
import { chooseRunSecrets, usageForRun } from "./model-secret-choice.ts";
import { withModelTurns } from "./model-turns.ts";
import { loadRunEnvValues, loadWorkspaceEnvValues, openRunEnvValues, sealRunEnvValues } from "./env-vars-store.ts";
import { redactSecrets, redactSecretsIn } from "./secrets.ts";
import {
  announceArchived,
  appendEvents,
  autoTitle,
  countQueuedMessages,
  enqueueMessage,
  generatedTitle,
  hasQueuedMessageId,
  hasQueuedMessages,
  isPlaceholderTitle,
  loadMessages,
  lockSession,
  messageTitleSource,
  newMessageId,
  loadQueuedMessages,
  publishQueue,
  queuedMessageFiles,
  unreadSteeredMessages,
  withdrawQueuedMessage,
} from "./sessions-store.ts";
import { canWrite, taskAssigneeOf } from "./session-access.ts";
import { toolSpecsFor } from "./platform-tools/registry.ts";
import { notifyRunFailedInTx } from "./inbox-produce.ts";
import { finishSubagentRun, mirrorSubagentProgress, prepareReportDelivery, reconcileWakes } from "./subagents.ts";
import { signal, watch } from "./signals.ts";
import { resumeForRun } from "./transcripts.ts";
import { saveEndpointReports } from "./model-secrets-store.ts";
import { saveRuntimeModels } from "./runtimes.ts";
import { MAX_DISPATCH_ATTEMPTS, QUEUE_CHECK_MS, WORKER_LEASE_MS, sweepLostWorkers } from "./dispatch.ts";
import { hasFullAccess } from "./worker-settings-store.ts";
import { sweepDiscoveries } from "./discoveries.ts";
import { connectorToolSpecsFor, loadConnectorsEnvironment } from "./connectors.ts";
import {
  leaseExpiryHint,
  pruneRunIssues,
  recordReportedIssue,
  recordRunIssue,
  runIssueContext,
} from "./run-issues.ts";
import { SERVER_STOPPED_ISSUE } from "./watchdog-kinds.ts";
import { queueNotice } from "./queue-notice.ts";
import { BUILT_IN_WORKER } from "./worker-token.ts";
import type { RunIssueReport, RunIssueSource, RunnerHealth } from "@apex/protocol/run-issues";

const envMs = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/**
 * Max silence allowed from a running runner before its run fails. Runners
 * heartbeat every 5 s, so a minute rides out a network or DNS blip (one failed
 * lookup in a guest takes 10 s) instead of failing a healthy run. A sandbox
 * that exits is reported by its worker at once; only a hung or cut-off runner
 * waits this long. APEX_RUN_LEASE_MS overrides it.
 */
export const LEASE_MS = envMs("APEX_RUN_LEASE_MS", 60_000);
/** Time a runner gets to acknowledge a cancel before the run is closed anyway. */
const CANCEL_GRACE_MS = 5_000;
/** How often the sweeper looks for expired leases. */
const SWEEP_INTERVAL_MS = 1_000;
/** A silence longer than this means the process was suspended (a laptop asleep). */
const GAP_THRESHOLD_MS = 5_000;

const CLIENT_MESSAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The prompt of a user message that only has files. */
export const FILES_ONLY_PROMPT = "(The user sent files without a message.)";

type FinalStatus = Extract<RunStatus, "completed" | "cancelled" | "failed">;

type CommandListener = {
  onCommand: (command: RunnerCommand) => void;
  /** The run ended; no more commands will come. May be called more than once. */
  onClose: () => void;
};

/** Outcome of a runner request: `not-found` also covers a wrong token. */
export type RunnerAccess<T> =
  | { status: "ok"; value: T }
  | { status: "closed" }
  | { status: "not-found" };

export class RunError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "RunError";
  }
}

const info = (run: Pick<RunRow, "id" | "status" | "error" | "trigger">): RunInfo => ({
  id: run.id,
  status: run.status,
  ...(run.error && { error: run.error }),
  trigger: run.trigger,
});

export const isActive = (status: RunStatus) => !isTerminalRunStatus(status);

/** The time `ms` from now. */
export const leaseFor = (ms: number) => fromNow(ms);

const hashToken = (token: string) => createHash("sha256").update(token).digest();

/**
 * Insert a queued run on a locked session and append its `run-updated` event.
 * `events` are applied first (e.g. the user message or a report message), so
 * the assignment's history includes them. A worker claims the run and creates
 * its sandbox; the backend never starts one.
 */
export async function queueRun(
  tx: Tx,
  opts: {
    session: SessionRow;
    prompt: string;
    events: SessionEvent[];
    agent: AssignedAgent;
    role: AgentRole;
    trigger: RunTrigger;
    parentRunId?: string;
    /** Overrides the role's default environment text (subagents pass theirs). */
    environment?: string;
    /** Overrides the role's platform tools (a director passes its own). */
    tools?: PlatformToolSpec[];
    /** Ask the agent to title the session from `prompt` (its first message). */
    generateTitle?: boolean;
  }
): Promise<RunInfo> {
  const runId = `run-${crypto.randomUUID()}`;
  const run: RunInfo = {
    id: runId,
    status: "queued",
    agentId: opts.agent.id,
    trigger: opts.trigger,
  };
  const agent = await withModelTurns(tx, opts.agent, opts.role, opts.session.id);
  await appendEvents(
    tx,
    opts.session.id,
    [...opts.events, { type: "run-updated", run }],
    runId
  );
  const history = await loadMessages(tx, opts.session.id);
  const files = assignFiles(history);
  // The SDK session an earlier run saved, when one fits this conversation.
  const resume = await resumeForRun(
    tx,
    opts.session.id,
    history.map((m) => m.id),
    agent.runtimes.map((runtime) => runtime.id)
  );
  const assignment: StoredRunAssignment = {
    runId,
    sessionId: opts.session.id,
    prompt: opts.prompt,
    history,
    agent,
    role: opts.role,
    environment:
      opts.environment ??
      (opts.role === "manager" ? await managerEnvironmentFor(tx, opts.session) : ""),
    tools: [
      ...(opts.tools ?? toolSpecsFor(opts.role)),
      // The workspace's connectors are tools for every agent. An account-level
      // session with no workspace has none.
      ...(opts.session.workspaceId ? await connectorToolSpecsFor(tx, opts.session.workspaceId, opts.role) : []),
    ],
    ...(opts.generateTitle && { generateTitle: true }),
    ...(opts.role !== "director" && (await hasFullAccess(tx)) && { fullAccess: true }),
    ...(files.length && { files }),
    ...(resume && { resume }),
  };
  // The workspace's environment variables are snapshotted, encrypted with the
  // run id, when the run is queued: edits and deletions apply to new runs
  // only. Directors never get them.
  const environmentVariablesCiphertext =
    opts.session.workspaceId && opts.role !== "director"
      ? sealRunEnvValues(runId, await loadWorkspaceEnvValues(tx, opts.session.workspaceId))
      : null;
  await tx.insert(runs).values({
    id: runId,
    sessionId: opts.session.id,
    status: "queued",
    trigger: opts.trigger,
    ...(opts.parentRunId && { parentRunId: opts.parentRunId }),
    // The token is created when a worker claims the run, not when it is queued.
    tokenHash: null,
    assignment,
    environmentVariablesCiphertext,
    // Not a deadline: when it passes unclaimed, the sweeper says why the run
    // waits and checks again (`announceQueueNotice`).
    leaseExpiresAt: leaseFor(QUEUE_CHECK_MS),
  });
  // Wakes the workers' long-polls. Sent inside the transaction, so nobody can
  // claim the run before it is committed.
  await signal(tx, { topic: "dispatch", type: "queued" });
  return run;
}

/**
 * A manager's environment text. A task session's names its task and a
 * workflow session's its node, whoever started the run: the assignment, a
 * member's message or a wake.
 */
async function managerEnvironmentFor(tx: Tx, session: SessionRow): Promise<string> {
  if (session.kind === "workflow") {
    // Dynamic import: workflow-runs.ts imports this module.
    const { environmentOfWorkflowSession } = await import("./workflow-runs.ts");
    return (await environmentOfWorkflowSession(tx, session.id)) ?? managerEnvironment();
  }
  if (session.kind !== "task" || !session.taskId) return managerEnvironment();
  const [task] = await tx
    .select({ number: tasks.number, title: tasks.title })
    .from(tasks)
    .where(eq(tasks.id, session.taskId));
  return task ? taskManagerEnvironment(task) : managerEnvironment();
}

/**
 * The longest queue a session can build up while its run works. Reaching it
 * is a client bug (or someone holding Enter), not a normal state.
 */
export const MAX_QUEUED_MESSAGES = 20;

/**
 * Record the user's turn (or drop the last reply for a regenerate), then queue
 * a run with the session's manager agent. Workers claim it. A message written
 * while the session is still working waits in its queue instead of being
 * refused; it becomes a run of its own when the run before it ends. Throws `RunError` on bad input.
 */
export async function startRun(
  sessionId: string,
  body: ChatRequest,
  workspaceId: string,
  userId: string
): Promise<StartRunResponse> {
  let started: StartRunResponse | undefined;

  try {
    await db().transaction(async (tx) => {
      const session = await lockSession(tx, sessionId);
      // A task session is checked below: anyone can read it, and writing in
      // it gets a clear 403 unless you are its task's assignee.
      if (
        !session ||
        session.workspaceId !== workspaceId ||
        (session.kind !== "task" && !canWrite(session, userId))
      ) {
        throw new RunError("Session not found", 404);
      }
      if (!isManagerSessionKind(session.kind)) {
        throw new RunError("This conversation is read-only.", 409);
      }
      // A manager session belongs to a workspace; only director sessions may
      // have no anchor.
      const sessionWorkspaceId = session.workspaceId;
      if (!sessionWorkspaceId) throw new RunError("Session not found", 404);
      // A task's manager works for the task's assignee: only they write to it,
      // and its runs use their agents and model secrets. A reassigned task's next turn is the new
      // assignee's.
      if (session.kind === "task") {
        const [task] = session.taskId
          ? await tx
              .select({ assigneeUserId: tasks.assigneeUserId })
              .from(tasks)
              .where(eq(tasks.id, session.taskId))
          : [];
        if (task?.assigneeUserId !== userId) {
          throw new RunError(
            "Only the task's assignee can talk to its manager. Assign the task to yourself first.",
            403
          );
        }
        if (session.userId !== userId) {
          await tx.update(sessions).set({ userId }).where(eq(sessions.id, sessionId));
          session.userId = userId;
        }
      }
      // Writing in an archived session brings it back to the sidebar: it is in
      // use again, and its new run belongs to the list people watch.
      if (session.archivedAt) {
        await tx
          .update(sessions)
          .set({ archivedAt: null })
          .where(eq(sessions.id, sessionId));
        await announceArchived(tx, sessionId, null);
        session.archivedAt = null;
      }
      // A run in progress, or messages already waiting for one to end: either
      // way a new message has to wait its turn.
      const busy = !!session.activeRun || (await hasQueuedMessages(tx, sessionId));
      // The agent's configuration is copied into the assignment: editing the
      // agent later doesn't change a run that has started.
      const manager = await agentForReply(tx, body.agentId, { ...session, workspaceId: sessionWorkspaceId });
      if (!manager.ok) throw new RunError(manager.error, manager.status);
      const history = await loadMessages(tx, sessionId);

      const events: SessionEvent[] = [];
      let prompt: string;
      const lastUser = history.findLast((m) => m.role === "user");
      if (body.regenerate) {
        // There is no reply to replace until the one in progress ends.
        if (busy) throw new RunError("A reply is already in progress for this session", 409);
        if (!lastUser) throw new RunError("Nothing to regenerate", 400);
        prompt = lastUser.versions[0] || (lastUser.attachments?.length ? FILES_ONLY_PROMPT : "");
        const last = history.at(-1);
        if (last?.role === "assistant") {
          events.push({ type: "message-removed", messageId: last.id });
        }
      } else {
        const text = typeof body.message === "string" ? body.message.trim() : "";
        // In the session's transaction, so two sends can't attach the same upload.
        const attachments = await claimUploads(tx, sessionId, body.attachments).catch((err) => {
          throw err instanceof FileError ? new RunError(err.message, err.status) : err;
        });
        if (!text && !attachments.length) throw new RunError("`message` is required", 400);
        prompt = text || FILES_ONLY_PROMPT;
        let id = newMessageId();
        if (body.messageId !== undefined) {
          if (
            typeof body.messageId !== "string" ||
            !CLIENT_MESSAGE_ID.test(body.messageId) ||
            history.some((m) => m.id === body.messageId) ||
            (await hasQueuedMessageId(tx, sessionId, body.messageId))
          ) {
            throw new RunError("`messageId` is invalid or already used", 400);
          }
          id = body.messageId;
        }
        if (busy) {
          if ((await countQueuedMessages(tx, sessionId)) >= MAX_QUEUED_MESSAGES) {
            throw new RunError(
              `This session already has ${MAX_QUEUED_MESSAGES} messages waiting. Wait for its reply to finish.`,
              429
            );
          }
          const steerRunId = body.steer === true ? await steerableRun(tx, session) : undefined;
          const queued = await enqueueMessage(tx, session, {
            messageId: id,
            text,
            agentId: manager.agent.id,
            attachments,
            ...(steerRunId && { steerRunId }),
          });
          if (steerRunId) await signal(tx, { topic: `run:${steerRunId}`, type: "message" });
          // Messages waiting with no run behind them (a run ended before they
          // were written) start now, oldest first.
          if (!session.activeRun) await startNextQueuedMessage(tx, session);
          started = { run: null, queued };
          return;
        }
        // Finished subagents the manager hasn't seen yet are delivered before
        // the user's message, in this run.
        const delivery = await prepareReportDelivery(tx, session);
        events.push(...delivery.events);
        // The first message names the session right away; the agent's own
        // title replaces it once the runner reports one.
        const message: ChatMessage = {
          id,
          role: "user",
          versions: [text],
          ...(attachments.length && { attachments }),
        };
        const title = autoTitle(session.title, messageTitleSource(message));
        if (title) events.push({ type: "session-updated", title });
        events.push({ type: "message-added", message });
        await markAttached(
          tx,
          attachments.map((file) => file.id),
          id
        );
        const run = await queueRun(tx, {
          session,
          prompt,
          events,
          agent: manager.agent,
          role: "manager",
          trigger: "user",
          generateTitle: !!title,
        });
        started = { run };
        if (delivery.ids.length) {
          await tx
            .update(subagents)
            .set({ delivery: "delivered", deliveredInRunId: run.id })
            .where(inArray(subagents.id, delivery.ids));
        }
        // A user message starts a fresh automatic-continuation budget.
        await tx.update(sessions).set({ autoWakes: 0 }).where(eq(sessions.id, sessionId));
        await dispatchPromptSent(tx, session, {
          text,
          attachments: attachments.map((file) => file.name),
          title,
        });
        return;
      }
      started = {
        run: await queueRun(tx, {
          session,
          prompt,
          events,
          agent: manager.agent,
          role: "manager",
          trigger: "user",
          // Regenerating a first reply that never got the session its title.
          generateTitle:
            history.filter((m) => m.role === "user").length === 1 &&
            isPlaceholderTitle(session.title, messageTitleSource(lastUser!)),
        }),
      };
    });
  } catch (err) {
    // `runs_one_active_per_session_idx`: another run is already in progress.
    if (isUniqueViolation(err)) {
      throw new RunError("A reply is already in progress for this session", 409);
    }
    throw err;
  }

  return started!;
}

/**
 * The prompt is a session event, for the workflows that watch for one. The payload shows the row as this transaction leaves
 * it: the first prompt names the session, and appending events sweeps
 * `updatedAt` forward.
 */
async function dispatchPromptSent(
  tx: Tx,
  session: SessionRow,
  prompt: { text: string; attachments: string[]; title: string | null }
) {
  // Only workspace sessions dispatch workflow events; a null anchor has none.
  if (!session.workspaceId) return;
  const { dispatchSessionEvents } = await import("./workflow-triggers.ts");
  await dispatchSessionEvents(tx, {
    workspaceId: session.workspaceId,
    session: {
      ...session,
      title: prompt.title ?? session.title,
      updatedAt: new Date(),
    },
    event: {
      on: "prompt_sent",
      text: prompt.text,
      attachments: prompt.attachments,
    },
  });
}

/**
 * Start the session's next queued message as its own run: the message joins the conversation and the run
 * gets it as its prompt, so the conversation's order and the run's history
 * agree. The caller holds the session lock and has found the session idle.
 *
 * Returns the run, or `null` when nothing waited, the session is archived, or
 * no manager can answer right now (the message stays queued; the sweeper tries
 * again).
 */
export async function startNextQueuedMessage(
  tx: Tx,
  session: SessionRow
): Promise<RunInfo | null> {
  if (!isManagerSessionKind(session.kind) || session.archivedAt) return null;
  const sessionWorkspaceId = session.workspaceId;
  if (!sessionWorkspaceId) return null;
  const [next] = await tx
    .select()
    .from(queuedMessages)
    .where(eq(queuedMessages.sessionId, session.id))
    .orderBy(asc(queuedMessages.id))
    .limit(1);
  if (!next) return null;
  const answering = { ...session, workspaceId: sessionWorkspaceId };
  let manager = await agentForReply(tx, next.agentId ?? undefined, answering);
  // The manager picked when the message was written may be gone or unable to
  // run by the time its turn starts: the session's manager answers instead,
  // exactly as a message written then would pick one.
  if (!manager.ok && next.agentId) {
    manager = await agentForReply(tx, undefined, answering);
  }
  if (!manager.ok) return null;

  const attachments = await queuedMessageFiles(tx, session.id, next.messageId);
  const message: ChatMessage = {
    id: next.messageId,
    role: "user",
    sentAt: next.createdAt.toISOString(),
    versions: [next.text],
    ...(attachments.length && { attachments }),
  };
  const events: SessionEvent[] = [];
  // Finished subagents the manager hasn't seen yet are delivered before the
  // user's message, as in a turn that started immediately.
  const delivery = await prepareReportDelivery(tx, session);
  events.push(...delivery.events);
  // The first message names the session right away; the agent's own title
  // replaces it once the runner reports one.
  const title = autoTitle(session.title, messageTitleSource(message));
  if (title) events.push({ type: "session-updated", title });
  events.push({ type: "message-added", message });
  await tx.delete(queuedMessages).where(eq(queuedMessages.id, next.id));

  const run = await queueRun(tx, {
    session,
    prompt: next.text || FILES_ONLY_PROMPT,
    events,
    agent: manager.agent,
    role: "manager",
    trigger: "user",
    generateTitle: !!title,
  });
  if (delivery.ids.length) {
    await tx
      .update(subagents)
      .set({ delivery: "delivered", deliveredInRunId: run.id })
      .where(inArray(subagents.id, delivery.ids));
  }
  // The others the last run's agent never got to read go to this one's: they
  // were sent to be read right away, not one reply at a time.
  await tx
    .update(queuedMessages)
    .set({ steerRunId: run.id })
    .where(and(eq(queuedMessages.sessionId, session.id), isNotNull(queuedMessages.steerRunId)));
  // A user message starts a fresh automatic-continuation budget.
  await tx.update(sessions).set({ autoWakes: 0 }).where(eq(sessions.id, session.id));
  await publishQueue(tx, session.id);
  await dispatchPromptSent(tx, session, {
    text: next.text,
    attachments: attachments.map((file) => file.name),
    title,
  });
  return run;
}

/**
 * The session's run, if its agent can still be given a message to read while it
 * works. One that no worker has claimed yet can: it reads the message as it starts.
 */
async function steerableRun(tx: Tx, session: SessionRow): Promise<string | undefined> {
  const run = session.activeRun && (await lockRun(tx, session.activeRun.id));
  return run && isActive(run.status) && !run.cancelRequested ? run.id : undefined;
}

/** The session behind a request on its queue, locked, or null when it isn't the user's to change. */
async function lockQueue(
  tx: Tx,
  { sessionId, workspaceId, userId }: { sessionId: string; workspaceId: string; userId: string }
): Promise<SessionRow | null> {
  const session = await lockSession(tx, sessionId);
  if (!session || session.workspaceId !== workspaceId || !isManagerSessionKind(session.kind)) {
    return null;
  }
  const [writer] =
    session.kind === "task"
      ? await tx
          .select({ taskAssigneeId: taskAssigneeOf })
          .from(sessions)
          .where(eq(sessions.id, session.id))
      : [];
  return canWrite({ ...session, taskAssigneeId: writer?.taskAssigneeId ?? null }, userId) ? session : null;
}

/**
 * Give a queued message to the agent that is working now instead of starting a
 * run with it afterwards. Without a run that can take it, the message
 * stays where it is and starts its own. Null when it isn't queued.
 */
export async function steerQueuedMessage(
  sessionId: string,
  messageId: string,
  workspaceId: string,
  userId: string
): Promise<QueuedMessage | null> {
  if (!isUuid(sessionId)) return null;
  return db().transaction(async (tx) => {
    const session = await lockQueue(tx, { sessionId, workspaceId, userId });
    if (!session) return null;
    const runId = await steerableRun(tx, session);
    if (runId) {
      await tx
        .update(queuedMessages)
        .set({ steerRunId: runId })
        .where(and(eq(queuedMessages.sessionId, sessionId), eq(queuedMessages.messageId, messageId)));
    }
    const queued = await loadQueuedMessages(tx, sessionId);
    const message = queued.find((m) => m.messageId === messageId);
    if (!message) return null;
    if (runId) {
      await publishQueue(tx, sessionId);
      await signal(tx, { topic: `run:${runId}`, type: "message" });
    }
    return message;
  });
}

/**
 * Take a message back out of a session's queue before its turn starts. `false` when it isn't queued (its turn already
 * started, or it never existed). Throws `RunError` (409) for one the agent is
 * being given now: it may already have read it.
 */
export async function withdrawQueuedTurn(
  sessionId: string,
  messageId: string,
  workspaceId: string,
  userId: string
): Promise<boolean> {
  if (!isUuid(sessionId)) return false;
  const dropped = await db().transaction(async (tx) => {
    const session = await lockQueue(tx, { sessionId, workspaceId, userId });
    if (!session) return null;
    const queued = await loadQueuedMessages(tx, sessionId);
    if (queued.some((message) => message.messageId === messageId && message.steering)) {
      throw new RunError("The agent is already getting this message. Stop the reply to take it back.", 409);
    }
    return withdrawQueuedMessage(tx, session, messageId);
  });
  // The rows are gone with the commit; their content follows.
  if (dropped?.length) await deleteStoredFiles(dropped);
  return dropped !== null;
}

/**
 * Start the next queued message of every session that has one and no run. The sweeper's safety net: `finishRun` starts the
 * next message in the run's own transaction, so this only finds what that
 * could not: a session nothing is running in whose queue is still full, e.g.
 * because no manager could answer then.
 */
export async function reconcileQueuedMessages() {
  const rows = await db()
    .selectDistinct({ id: sessions.id })
    .from(sessions)
    .innerJoin(queuedMessages, eq(queuedMessages.sessionId, sessions.id))
    .where(and(isNull(sessions.activeRun), isNull(sessions.archivedAt)))
    .limit(20);
  for (const { id } of rows) {
    await db()
      .transaction(async (tx) => {
        const [session] = await tx
          .select()
          .from(sessions)
          .where(and(eq(sessions.id, id), isNull(sessions.activeRun), isNull(sessions.archivedAt)));
        if (!session) return;
        await startNextQueuedMessage(tx, session);
      })
      .catch((err) => console.error(`[runs] Starting the next message of ${id} failed:`, err));
  }
}

/**
 * Put a run back in the queue under its own lease, for another claim. Sends
 * the dispatch signal. `dispatch_attempts` is kept, so the run runs out of
 * attempts if no sandbox ever attaches.
 */
export async function requeueRunInTx(
  tx: Tx,
  run: RunRow,
  /** Why: kept as a `requeued` run issue. */
  why: { reason: string; source?: RunIssueSource; details?: Record<string, unknown> }
): Promise<void> {
  await recordRunIssue(tx, {
    runId: run.id,
    sessionId: run.sessionId,
    attempt: run.dispatchAttempts,
    workerId: run.workerId,
    source: why.source ?? "backend",
    kind: "requeued",
    message: `Attempt ${run.dispatchAttempts} goes back in the queue: ${why.reason}`,
    details: { ...(await runIssueContext(tx, run)), ...why.details },
  });
  await tx
    .update(runs)
    .set({
      workerId: null,
      claimedAt: null,
      sandboxId: null,
      isolation: null,
      engine: null,
      tokenHash: null,
      leaseExpiresAt: leaseFor(QUEUE_CHECK_MS),
    })
    .where(eq(runs.id, run.id));
  await signal(tx, { topic: "dispatch", type: "queued" });
}

/** A queued run's `run-updated` info, with why it waits when it does. */
const queuedInfo = (run: RunRow, waiting?: string): RunInfo => ({
  ...info(run),
  agentId: run.assignment.agent.id,
  ...(waiting && { waiting }),
});

/**
 * The sweeper's turn on a run no worker has claimed (its lease passed): tell
 * its session why it waits when that changed, and look again in
 * `QUEUE_CHECK_MS`. The caller holds the run's lock.
 */
async function announceQueueNotice(tx: Tx, run: RunRow): Promise<void> {
  const [session] = await tx
    .select({ activeRun: sessions.activeRun, userId: sessions.userId })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  const waiting = await queueNotice(tx, run, session?.userId ?? null);
  if (session?.activeRun?.id === run.id && session.activeRun.waiting !== waiting) {
    await appendEvents(tx, run.sessionId, [{ type: "run-updated", run: queuedInfo(run, waiting) }], run.id);
  }
  await tx
    .update(runs)
    .set({ leaseExpiresAt: leaseFor(QUEUE_CHECK_MS) })
    .where(eq(runs.id, run.id));
}

/**
 * A worker claimed the run: its session stops saying why it waited. The
 * caller holds the run's lock; the session is locked only when it says so.
 */
export async function clearQueueNotice(tx: Tx, run: RunRow): Promise<void> {
  const [session] = await tx
    .select({ activeRun: sessions.activeRun })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  if (session?.activeRun?.id !== run.id || !session.activeRun.waiting) return;
  await appendEvents(tx, run.sessionId, [{ type: "run-updated", run: queuedInfo(run) }], run.id);
}

/** Ask the run's runner to stop. Idempotent. `null` if there is no such run. */
export async function cancelRun(
  runId: string,
  workspaceId: string | null,
  userId?: string
): Promise<RunInfo | null> {
  return db().transaction((tx) => cancelRunInTx(tx, runId, workspaceId, userId));
}

/**
 * `cancelRun` as part of `tx`.  `workspaceId` is
 * null for an account-level session with no workspace anchor.
 */
export async function cancelRunInTx(
  tx: Tx,
  runId: string,
  workspaceId: string | null,
  userId?: string
): Promise<RunInfo | null> {
  const run = await lockRun(tx, runId);
  if (!run) return null;
  const [session] = await tx
    .select({
      workspaceId: sessions.workspaceId,
      userId: sessions.userId,
      kind: sessions.kind,
      taskAssigneeId: taskAssigneeOf,
    })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  if (!session || session.workspaceId !== workspaceId) return null;
  if (userId && !canWrite(session, userId)) return null;
  if (!isActive(run.status) || run.cancelRequested) return info(run);

  if (!run.attached) {
    // The runner hasn't started work yet: close the run right away. Its
    // assignment request will get `closed` and it will exit.
    await tx.update(runs).set({ cancelRequested: true }).where(eq(runs.id, run.id));
    return finishRun(tx, run, "cancelled");
  }
  await tx
    .update(runs)
    .set({ cancelRequested: true, leaseExpiresAt: leaseFor(CANCEL_GRACE_MS) })
    .where(eq(runs.id, run.id));
  await signal(tx, { topic: `run:${run.id}`, type: "cancel" });
  return info(run);
}

/** `GET /api/runner/runs/:id`: the runner picks up its job. */
export async function getAssignment(
  runId: string,
  token: string | null
): Promise<RunnerAccess<RunAssignment>> {
  const queued = await authorize(null, runId, token);
  const usage = queued && isActive(queued.status) ? await usageForRun(queued) : new Map();
  return db().transaction(async (tx) => {
    const run = await authorize(tx, runId, token);
    if (!run) return { status: "not-found" };
    if (!isActive(run.status)) return { status: "closed" };
    await tx
      .update(runs)
      .set({
        attached: true,
        lastContactAt: sql`now()`,
        ...(!run.cancelRequested && { leaseExpiresAt: leaseFor(LEASE_MS) }),
      })
      .where(eq(runs.id, run.id));
    // The stored assignment has no isolation: it is known only once a worker
    // claims the run, and a requeued run can land on a different provider.
    const isolation: SandboxIsolation = isSandboxIsolation(run.isolation)
      ? run.isolation
      : "none";
    const filesOutdated = await workedElsewhereSince(tx, run);
    const director = run.assignment.role === "director";
    // Full access needs the user's switch on twice: when the run was queued
    // (its instructions are from then) and now, so turning it off stops every
    // run that hasn't started. A sandbox doesn't need it.
    const fullAccess =
      isolation === "none" &&
      !director &&
      run.assignment.fullAccess === true &&
      (await hasFullAccess(tx));
    const fullAccessOffered = isolation === "none" && !director && !fullAccess && isLocalMode();
    const { git, repositories, merges } = director
      ? { git: null, repositories: [], merges: null }
      : await loadGitAssignment(tx, run);
    // Model secrets belong to users: a run gets the
    // secrets of the user whose session it is — the chat's member, the
    // assignee who started a task's manager, the manager's user for its
    // subagents, a workflow's executor, a director's account. Of every
    // provider, not only the ones its chain uses: the runner's model discovery
    // reports what each runtime can reach with them.
    const [session] = await tx
      .select({ workspaceId: sessions.workspaceId, userId: sessions.userId })
      .from(sessions)
      .where(eq(sessions.id, run.sessionId));
    const { modelSecrets, secretChoices, modelEndpoints, resumeSecretId } = await chooseRunSecrets(
      tx,
      run,
      session?.userId ?? null,
      usage
    );
    const { resume } = run.assignment;
    // The workspace's environment variables, from the run's queued snapshot.
    // A run from an older backend (no snapshot) gets one sealed on this first
    // fetch, so later edits don't change a run that has started either.
    let environmentVariables: Record<string, string> = {};
    if (session && run.assignment.role !== "director") {
      if (run.environmentVariablesCiphertext === null || run.environmentVariablesCiphertext === undefined) {
        environmentVariables = session.workspaceId
          ? await loadWorkspaceEnvValues(tx, session.workspaceId)
          : {};
        if (session.workspaceId) {
          await tx
            .update(runs)
            .set({ environmentVariablesCiphertext: sealRunEnvValues(run.id, environmentVariables) })
            .where(eq(runs.id, run.id));
        }
      } else {
        environmentVariables = openRunEnvValues(run.id, run.environmentVariablesCiphertext);
      }
    }
    // The knowledge base's titles, fresh for every run, for the runs that can
    // search it.
    const knowledge =
      session && run.assignment.tools?.some((tool) => tool.name === "search_knowledge")
        ? await loadKnowledgeEnvironment(tx, session.workspaceId, run.assignment.role)
        : null;
    // The connectors section, for the runs that have their tools.
    const connectorTools = (run.assignment.tools ?? []).map((tool) => tool.name);
    const connectorsText =
      session && session.workspaceId && connectorTools.includes("call_connector_tool")
        ? await loadConnectorsEnvironment(tx, session.workspaceId, {
            tools: connectorTools,
            role: run.assignment.role ?? "manager",
          })
        : null;
    // The merge tools' rules, for the runs that have them.
    const mergesText = run.assignment.tools?.some((tool) => tool.name === "claim_merge")
      ? mergesEnvironment(run.assignment.role ?? "manager")
      : null;
    return {
      status: "ok",
      value: {
        ...run.assignment,
        isolation,
        ...(filesOutdated && { filesOutdated }),
        fullAccess,
        fullAccessOffered,
        git,
        modelSecrets,
        secretChoices,
        ...(modelEndpoints.length && { modelEndpoints }),
        ...(resume && { resume: { ...resume, ...(resumeSecretId && { secretId: resumeSecretId }) } }),
        environmentVariables,
        environment: withEnvironment(
          run.assignment,
          { isolation, fullAccess, fullAccessOffered },
          git,
          repositories,
          merges,
          knowledge,
          mergesText,
          connectorsText
        ),
      },
    };
  });
}

/**
 * Whether the session's last run worked in other files than an earlier one that
 * worked where this run is: on another worker, on its other engine or in the
 * other kind of sandbox. Files that are still here are then not where the session left off.
 */
async function workedElsewhereSince(tx: Tx, run: RunRow): Promise<boolean> {
  const here = sql<number>`${runs.workerId} is ${run.workerId} and ${runs.isolation} is ${run.isolation} and ${runs.engine} is ${run.engine}`;
  const earlier = await tx
    .select({ here })
    .from(runs)
    .where(and(eq(runs.sessionId, run.sessionId), eq(runs.attached, true), lt(runs.createdAt, run.createdAt)))
    .groupBy(here)
    .orderBy(sql`max(${runs.createdAt}) desc`);
  return earlier.length === 2 && !earlier[0].here;
}

/** The knowledge base section of a run's environment. */
async function loadKnowledgeEnvironment(
  tx: Tx,
  workspaceId: string | null,
  role: StoredRunAssignment["role"]
): Promise<string> {
  // A director whose account has no workspace yet sees ApexBuild's own
  // articles only.
  const { titles, total } = workspaceId
    ? await workspaceArticleTitles(
        tx,
        workspaceId,
        MAX_LISTED_ARTICLES,
        // Directors see director-level articles too. A workspace agent never does.
        role === "director" ? "director" : "workspace"
      )
    : { titles: [], total: 0 };
  return knowledgeEnvironment({
    // A workspace agent never lists a director-level built-in such as
    // apex-agents; a director sees every article.
    builtin: builtinArticles().filter(
      (article) => role === "director" || article.level === "workspace"
    ),
    workspace: titles,
    workspaceTotal: total,
    role,
    levels: role === "director" ? ["workspace", "director"] : ["workspace"],
  });
}

/**
 * The stored environment text plus what this attempt's isolation allows, the
 * repositories, the knowledge base, the workspace's
 * connectors, and the files the runner restores.
 */
function withEnvironment(
  assignment: StoredRunAssignment,
  confinement: Parameters<typeof isolationEnvironment>[0],
  git: RunAssignment["git"],
  repositories: Parameters<typeof repositoriesEnvironment>[0],
  merges: Parameters<typeof repositoriesEnvironment>[2],
  knowledge: string | null = null,
  mergesText: string | null = null,
  connectorsText: string | null = null
): string {
  const director = assignment.role === "director";
  const parts = [
    assignment.environment.trim(),
    director ? directorIsolationEnvironment() : isolationEnvironment(confinement),
  ];
  if (git) parts.push(repositoriesEnvironment(repositories, git, merges));
  if (mergesText) parts.push(mergesText);
  if (knowledge) parts.push(knowledge);
  if (connectorsText) parts.push(connectorsText);
  // A director has no files, no git and no shell: the files section would
  // promise tools it doesn't have.
  if (!director) {
    parts.push(
      filesEnvironment({
        files: assignment.files ?? [],
        history: assignment.history,
        omitted: countHistoryFiles(assignment.history) - (assignment.files?.length ?? 0),
        role: assignment.role,
      })
    );
  } else {
    parts.push(
      "# Files\n\nYou have no files and no working directory. Everything you need is in your tools and the conversation; never claim to have read or written a file."
    );
  }
  return parts.filter(Boolean).join("\n\n");
}

/**
 * `POST /api/runner/runs/:id/runtimes`: record the models this runner can run.
 * Runners send this at startup and every minute, so the agent model pickers follow
 * the sandbox environment. Reports are only accepted while the run is active.
 */
export async function reportRuntimeModels(
  runId: string,
  token: string | null,
  report: RuntimeModelsReport
): Promise<RunnerAccess<null>> {
  const run = await authorize(null, runId, token);
  if (!run) return { status: "not-found" };
  if (!isActive(run.status)) return { status: "closed" };
  await saveRuntimeModels(runId, report);
  if (report.endpoints) {
    const [session] = await db().select({ userId: sessions.userId }).from(sessions).where(eq(sessions.id, run.sessionId));
    await saveEndpointReports(session?.userId ?? null, report.endpoints);
  }
  return { status: "ok", value: null };
}

/**
 * Mask the workspace's environment variable values in what a runner sends
 * and we store: message text, tool input and output, step text, titles and
 * errors. The runner masks them too; the
 * backend does it again so a retry or an older runner can't leak one.
 */
function redactTool(tool: ChatTool, secrets: Record<string, string>): ChatTool {
  return {
    ...tool,
    input: redactSecretsIn(tool.input, secrets),
    ...(tool.output !== undefined && { output: redactSecretsIn(tool.output, secrets) }),
    ...(tool.errorText !== undefined && { errorText: redactSecrets(tool.errorText, secrets) }),
  };
}

function redactRunnerEvent(event: RunnerEvent, secrets: Record<string, string>): RunnerEvent {
  switch (event.type) {
    case "text-delta":
    case "reasoning-delta":
      return { ...event, delta: redactSecrets(event.delta, secrets)! };
    case "tool-updated":
      return { ...event, tool: redactTool(event.tool, secrets) };
    case "agent-updated": {
      const agent: AgentSession = {
        ...event.agent,
        manager: {
          ...event.agent.manager,
          step: redactSecrets(event.agent.manager.step, secrets)!,
        },
        ...(event.agent.branch && {
          branch: {
            ...event.agent.branch,
            lastCommit: {
              ...event.agent.branch.lastCommit,
              message: redactSecrets(event.agent.branch.lastCommit.message, secrets)!,
            },
          },
        }),
      };
      return { ...event, agent };
    }
    case "message-start":
      return {
        ...event,
        ...(event.sources && {
          sources: event.sources.map((source) => ({
            title: redactSecrets(source.title, secrets)!,
            href: redactSecrets(source.href, secrets)!,
          })),
        }),
      };
    case "session-title":
      return { ...event, title: redactSecrets(event.title, secrets)! };
    case "run-finished":
      return {
        ...event,
        ...(event.error !== undefined && { error: redactSecrets(event.error, secrets)! }),
        ...(event.workspace && { workspace: redactSecretsIn(event.workspace, secrets) }),
      };
    default:
      return event;
  }
}

/**
 * `POST /api/runner/runs/:id/events`: accept a batch of (already validated)
 * events in order, in one transaction. Duplicates are skipped; anything after
 * the run ends is dropped. The response is `closed` once the run has ended,
 * including when this batch ended it; `lastSeq` tells the runner what was
 * accepted.
 */
export async function ingestEvents(
  runId: string,
  token: string | null,
  events: RunnerEvent[],
  /** The runner's health, when the batch carried one. */
  health?: RunnerHealth | null
): Promise<RunnerAccess<RunnerEventsResponse>> {
  return db().transaction(async (tx) => {
    const run = await authorize(tx, runId, token);
    if (!run) return { status: "not-found" };
    if (!isActive(run.status)) {
      return {
        status: "ok",
        value: { status: "closed", lastSeq: run.workerSeq, cancelRequested: run.cancelRequested },
      };
    }

    // Mask the workspace's environment variable values in everything this
    // batch stores: deltas, tool results, steps, titles and errors.
    const runScope =
      run.environmentVariablesCiphertext === null || run.environmentVariablesCiphertext === undefined
        ? await tx
            .select({ workspaceId: sessions.workspaceId })
            .from(sessions)
            .where(eq(sessions.id, run.sessionId))
            .then((rows) => rows[0])
        : null;
    const envValues = await loadRunEnvValues(tx, run, runScope?.workspaceId);
    const storedEvents = Object.keys(envValues).length
      ? events.map((event) => redactRunnerEvent(event, envValues))
      : events;

    // Message ids already used in the session, and the ones this run wrote.
    const ids = [...new Set(storedEvents.flatMap((e) => ("messageId" in e ? [e.messageId] : [])))];
    const existing = ids.length
      ? await tx
          .select({ id: messages.id, role: messages.role, runId: messages.runId })
          .from(messages)
          .where(and(eq(messages.sessionId, run.sessionId), inArray(messages.id, ids)))
      : [];
    const taken = new Set(existing.map((m) => m.id));
    const owned = new Set(
      existing.filter((m) => m.role === "assistant" && m.runId === run.id).map((m) => m.id)
    );

    let status = run.status;
    let workerSeq = run.workerSeq;
    let finish: { status: FinalStatus; error?: string; workspace?: RunWorkspaceState } | undefined;
    /** What the parent's panel should hear about, once the child session is locked. */
    let subagentStarted = false;
    let lastAgent: AgentSession | undefined;
    /** A run titles its session once. */
    let titled = false;
    /** What the user sent the agent while it worked, and it has read now. */
    const read: ChatMessage[] = [];
    const out: SessionEvent[] = [];
    for (const event of storedEvents) {
      if (finish) break;
      if (event.seq <= workerSeq) continue;
      workerSeq = event.seq;

      switch (event.type) {
        case "heartbeat":
          break;

        case "run-started":
          subagentStarted = true;
          if (status === "queued") {
            status = "running";
            // The full info: the reducer replaces `activeRun` with it.
            out.push({
              type: "run-updated",
              run: { ...info({ ...run, status }), agentId: run.assignment.agent.id },
            });
          }
          break;

        case "message-start":
          if (taken.has(event.messageId)) break;
          taken.add(event.messageId);
          owned.add(event.messageId);
          out.push({
            type: "message-added",
            message: {
              id: event.messageId,
              role: "assistant",
              versions: [""],
              streaming: true,
              ...(event.sources && { sources: event.sources }),
            },
          });
          break;

        case "reasoning-delta":
        case "text-delta":
          if (owned.has(event.messageId)) {
            out.push({ type: event.type, messageId: event.messageId, delta: event.delta });
          }
          break;

        case "reasoning-end":
          if (owned.has(event.messageId)) {
            out.push({ type: event.type, messageId: event.messageId, duration: event.duration });
          }
          break;

        case "tool-updated":
          if (owned.has(event.messageId)) {
            out.push({ type: event.type, messageId: event.messageId, tool: event.tool });
          }
          break;

        case "message-finish":
          if (owned.has(event.messageId)) {
            out.push({ type: "message-finished", messageId: event.messageId });
          }
          break;

        case "agent-updated":
          lastAgent = event.agent;
          out.push({ type: "agent-updated", agent: event.agent });
          break;

        case "session-title": {
          if (!run.assignment.generateTitle || titled) break;
          titled = true;
          // Locks the run's session; `appendEvents` below relocks it.
          const session = await lockSession(tx, run.sessionId);
          const asked = run.assignment.history.findLast((m) => m.role === "user");
          const title =
            session &&
            asked &&
            generatedTitle(session.title, messageTitleSource(asked), event.title);
          if (title) out.push({ type: "session-updated", title });
          break;
        }

        case "file-attached": {
          if (!owned.has(event.messageId)) break;
          const file = await runFile(tx, run.id, event.fileId);
          if (!file) break;
          if (!file.messageId) await markAttached(tx, [file.id], event.messageId);
          out.push({
            type: "attachment-added",
            messageId: event.messageId,
            attachment: toAttachment(file),
          });
          break;
        }

        case "user-message-read": {
          const message = await takeSteeredMessage(tx, run, event.messageId);
          if (!message) break;
          taken.add(message.id);
          read.push(message);
          out.push(
            { type: "message-added", message },
            { type: "queue-updated", queued: await loadQueuedMessages(tx, run.sessionId) }
          );
          break;
        }

        case "run-finished":
          finish = {
            // A runner that was asked to cancel reports "cancelled"; trust only that.
            status: event.status === "cancelled" && !run.cancelRequested ? "failed" : event.status,
            ...(event.error && { error: event.error }),
            ...(event.workspace && { workspace: event.workspace }),
          };
          break;
      }
    }

    // Before the subagent's mirror, which shows its runs as stored.
    await tx
      .update(runs)
      .set({
        status,
        workerSeq,
        attached: true,
        ...(run.status === "queued" && status === "running" && { startedAt: sql`now()` }),
        ...(lastAgent && {
          agentName: lastAgent.manager.name,
          model: lastAgent.manager.model,
          runtime: lastAgent.manager.runtime ?? null,
          stats: lastAgent.manager.stats,
        }),
        lastContactAt: sql`now()`,
        ...(health && { runnerHealth: health }),
        ...(finish?.workspace && { workspaceState: finish.workspace }),
        // Once a cancel is pending the grace period is fixed; events don't extend it.
        ...(!run.cancelRequested && { leaseExpiresAt: leaseFor(LEASE_MS) }),
      })
      .where(eq(runs.id, run.id));
    await appendEvents(tx, run.sessionId, out, run.id);
    if (read.length) {
      // A user message starts a fresh automatic-continuation budget.
      const [session] = await tx
        .update(sessions)
        .set({ autoWakes: 0 })
        .where(eq(sessions.id, run.sessionId))
        .returning();
      for (const message of read) {
        await dispatchPromptSent(tx, session, {
          text: message.versions[0],
          attachments: (message.attachments ?? []).map((file) => file.name),
          title: null,
        });
      }
    }
    // The child session is locked now; mirroring locks the parent second.
    if (subagentStarted || lastAgent) {
      await mirrorSubagentProgress(tx, run, {
        started: subagentStarted,
        agent: lastAgent,
        final: !!finish,
      });
    }
    if (finish) {
      await finishRun(tx, run, finish.status, finish.error, {
        kind: "runner_reported_failure",
        source: "runner",
        ...(health && { details: { runnerHealth: health } }),
      });
    }

    return {
      status: "ok",
      value: {
        status: finish ? "closed" : "ok",
        lastSeq: workerSeq,
        cancelRequested: run.cancelRequested,
      },
    };
  });
}

/** Take a message the run's agent has read out of the queue: it is part of the conversation now. */
async function takeSteeredMessage(tx: Tx, run: RunRow, messageId: string): Promise<ChatMessage | null> {
  const [row] = await tx
    .delete(queuedMessages)
    .where(
      and(
        eq(queuedMessages.sessionId, run.sessionId),
        eq(queuedMessages.messageId, messageId),
        eq(queuedMessages.steerRunId, run.id)
      )
    )
    .returning();
  if (!row) return null;
  const attachments = await queuedMessageFiles(tx, run.sessionId, row.messageId);
  return {
    id: row.messageId,
    role: "user",
    sentAt: row.createdAt.toISOString(),
    versions: [row.text],
    ...(attachments.length && { attachments }),
  };
}

/** What the run's agent is to read while it works and hasn't read yet, as the runner gets it. */
async function steeredMessages(run: RunRow): Promise<SteeredMessage[]> {
  return db().transaction(async (tx) => {
    const rows = await unreadSteeredMessages(tx, run);
    if (!rows.length) return [];
    // Named as the next run will find them: after the conversation's files, in its order.
    const conversation = await loadMessages(tx, run.sessionId);
    for (const row of rows) {
      const attachments = await queuedMessageFiles(tx, run.sessionId, row.messageId);
      conversation.push({ id: row.messageId, role: "user", versions: [row.text], attachments });
    }
    const files = assignFiles(conversation);
    return rows.map((row) => {
      const ids = conversation.find((message) => message.id === row.messageId)?.attachments ?? [];
      const own = files.filter((file) => ids.some(({ id }) => id === file.id));
      return { id: row.messageId, text: row.text || FILES_ONLY_PROMPT, ...(own.length && { files: own }) };
    });
  });
}

/**
 * `GET /api/runner/runs/:id/commands`: deliver commands to the runner as they
 * happen. A cancel requested earlier is delivered
 * before this returns, and so are the messages its agent hasn't read yet.
 * Returns the unsubscribe function.
 */
export async function subscribeCommands(
  runId: string,
  token: string | null,
  listener: CommandListener
): Promise<RunnerAccess<() => void>> {
  let authorized = false;
  let run: RunRow | null;
  const sendMessages = async (run: RunRow) => {
    for (const message of await steeredMessages(run)) listener.onCommand({ type: "message", message });
  };

  // Watch first, then read, so a cancel or close that lands in between is
  // seen by the read. Signals before the token is checked are dropped.
  const unwatch = await watch(`run:${runId}`, {
    onSignal: (type) => {
      if (!authorized) return;
      if (type === "cancel") listener.onCommand({ type: "cancel" });
      else if (type === "message") {
        void sendMessages(run!).catch((err) => console.error(`[runs] Sending ${runId} its messages failed:`, err));
      } else listener.onClose();
    },
  });
  try {
    run = await authorize(null, runId, token);
  } catch (err) {
    unwatch();
    throw err;
  }
  if (!run) {
    unwatch();
    return { status: "not-found" };
  }
  if (!isActive(run.status)) {
    unwatch();
    return { status: "closed" };
  }
  authorized = true;
  if (run.cancelRequested) listener.onCommand({ type: "cancel" });
  try {
    await sendMessages(run);
  } catch (err) {
    unwatch();
    throw err;
  }
  return { status: "ok", value: unwatch };
}

/**
 * Record this tick and, if the last one is longer ago than
 * `GAP_THRESHOLD_MS` (the computer was asleep),
 * extend every lease by the gap: the runners and the workers were suspended
 * with us, or couldn't reach us. Without it the first tick after a sleep would close live runs as
 * "the runner stopped responding". Returns `null` on the first tick ever.
 *
 * The server also calls it before it serves, so that the runs external workers
 * kept going while it was away get that time back, once.
 */
export async function shiftLeasesForGap(): Promise<{ gapMs: number; runs: number } | null> {
  const shifted = await db().transaction(async (tx) => {
    const now = new Date();
    const [previous] = await tx.select().from(controlPlane).where(eq(controlPlane.id, 1));
    await tx
      .insert(controlPlane)
      .values({ id: 1, sweptAt: now })
      .onConflictDoUpdate({ target: controlPlane.id, set: { sweptAt: now } });
    if (!previous) return null;

    const gapMs = now.getTime() - previous.sweptAt.getTime();
    if (!(gapMs > GAP_THRESHOLD_MS)) return { gapMs, runs: 0 };

    const shiftedRuns = await tx
      .update(runs)
      .set({
        leaseExpiresAt: sql`${runs.leaseExpiresAt} + ${gapMs}`,
        // A claim made just before the gap looks stale to `heartbeat()`
        // (CLAIM_ACK_MS) and to `sweepLostWorkers`; moving `claimed_at` gives
        // the worker the time to attach that it had before.
        claimedAt: sql`case when not ${runs.attached} then ${runs.claimedAt} + ${gapMs} else ${runs.claimedAt} end`,
      })
      .where(inArray(runs.status, ACTIVE_RUN_STATUSES))
      .returning({ id: runs.id });
    await tx
      .update(modelDiscoveries)
      .set({
        leaseExpiresAt: sql`${modelDiscoveries.leaseExpiresAt} + ${gapMs}`,
        claimedAt: sql`${modelDiscoveries.claimedAt} + ${gapMs}`,
      })
      .where(inArray(modelDiscoveries.status, ACTIVE_RUN_STATUSES));
    await tx.update(workers).set({ lastSeenAt: sql`${workers.lastSeenAt} + ${gapMs}` });
    return { gapMs, runs: shiftedRuns.length };
  });

  if (shifted && shifted.gapMs > GAP_THRESHOLD_MS) {
    console.log(
      `[runs] No sweep for ${Math.round(shifted.gapMs / 1000)} s; extended ${shifted.runs} leases.`
    );
  }
  return shifted;
}

/** Why a worker's runs are settled: what the runs that fail or go back in the queue say. */
type SettleReason = { failed: string; requeued: string; check: string; kind: string };

export type SettledRuns = { failed: number; requeued: number };

/**
 * Settle everything a worker holds, as part of `tx`, because it is gone for
 * good: a run whose runner had started fails (its reply is cut off), one that
 * was only claimed goes back in the queue, and a cancelled one is closed.
 * Model checks fail. The worker's own rows go too.
 */
export async function settleWorkerInTx(tx: Tx, workerId: string, why: SettleReason): Promise<SettledRuns> {
  const result = { failed: 0, requeued: 0 };
  const held = await tx
    .select()
    .from(runs)
    .where(and(inArray(runs.status, ACTIVE_RUN_STATUSES), eq(runs.workerId, workerId)));
  for (const { id } of held) {
    // Ending one run can change another: read each when its turn comes.
    const run = await lockRun(tx, id);
    if (!run || !isActive(run.status) || run.workerId !== workerId) continue;
    if (run.cancelRequested) {
      await finishRun(tx, run, "cancelled");
    } else if (run.attached) {
      result.failed++;
      await finishRun(tx, run, "failed", why.failed, { kind: why.kind });
    } else {
      result.requeued++;
      await requeueRunInTx(tx, run, { reason: why.requeued });
      // Not the run's fault, so it costs no attempt.
      await tx
        .update(runs)
        .set({ dispatchAttempts: Math.max(0, run.dispatchAttempts - 1) })
        .where(eq(runs.id, id));
    }
  }
  await tx
    .update(modelDiscoveries)
    .set({ status: "failed", error: why.check, finishedAt: new Date() })
    .where(and(inArray(modelDiscoveries.status, ACTIVE_RUN_STATUSES), eq(modelDiscoveries.workerId, workerId)));
  await tx.delete(workers).where(eq(workers.id, workerId));
  await tx.delete(workerInstances).where(eq(workerInstances.workerId, workerId));
  return result;
}

/**
 * Settle what the built-in worker held, when the server stops and again before
 * it serves (after a crash): that worker and its runners go with the server's
 * process. Runs on external workers go on, and their runners reconnect.
 */
export async function settleRuns(reason: string): Promise<SettledRuns> {
  return db().transaction((tx) =>
    settleWorkerInTx(tx, BUILT_IN_WORKER, {
      failed: reason,
      requeued: "The server stopped before its runner started.",
      check: "The server was stopped during the check.",
      kind: SERVER_STOPPED_ISSUE,
    })
  );
}

/**
 * Close runs whose lease expired every `SWEEP_INTERVAL_MS`, in this process.
 * Idempotent.
 */
export function startRunSweeper() {
  const g = globalThis as unknown as { __apexRunSweeper?: ReturnType<typeof setInterval> };
  if (g.__apexRunSweeper) return;

  let sweeping = false;
  let failing = false;
  g.__apexRunSweeper = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      // Before the expiry checks: an outage must not look like silent runners.
      await shiftLeasesForGap();
      await sweepExpiredLeases();
      await sweepLostWorkers();
      await sweepDiscoveries();
      const { sweepWorkflowRuns } = await import("./workflow-runs.ts");
      await sweepWorkflowRuns();
      const { sweepScheduledWorkflows } = await import("./workflow-triggers.ts");
      await sweepScheduledWorkflows();
      const { sweepScheduledRebuilds } = await import("./workspace-images-store.ts");
      await sweepScheduledRebuilds();
      // Not awaited: a slow GitHub call must not hold up the lease checks.
      const { sweepCiWatches } = await import("./ci-watch.ts");
      void sweepCiWatches().catch((err) =>
        console.error("[ci-watch] Sweeping failed:", err)
      );
      const { sweepAutoMerges } = await import("./pull-requests.ts");
      void sweepAutoMerges().catch((err) =>
        console.error("[auto-merge] Sweeping failed:", err)
      );
      await reconcileWakes();
      await reconcileQueuedMessages();
      // Hourly at most, and not in the way of the lease checks.
      void sweepUnattachedFiles().catch((err) =>
        console.error("[files] Sweeping unattached uploads failed:", err)
      );
      void pruneRunIssues().catch((err) =>
        console.error("[run-issue] Pruning old issues failed:", err)
      );
      if (failing) console.log("[runs] Lease sweeper recovered.");
      failing = false;
    } catch (err) {
      // Typically the database is down; say so once, not every second.
      if (!failing) console.error("[runs] Lease sweeper failed; retrying quietly:", err);
      failing = true;
    } finally {
      sweeping = false;
    }
  }, SWEEP_INTERVAL_MS);
  g.__apexRunSweeper.unref();
}

/** Stop the sweeper. Safe to call when it was never started. */
export function stopRunSweeper() {
  const g = globalThis as unknown as { __apexRunSweeper?: ReturnType<typeof setInterval> };
  if (!g.__apexRunSweeper) return;
  clearInterval(g.__apexRunSweeper);
  delete g.__apexRunSweeper;
}

/**
 * Close (or requeue) runs whose lease ran out, and tell the sessions of runs
 * still waiting for a worker why they wait. Exported for the tests.
 */
export async function sweepExpiredLeases() {
  const expired = await db()
    .select({ id: runs.id })
    .from(runs)
    .where(and(inArray(runs.status, ACTIVE_RUN_STATUSES), lt(runs.leaseExpiresAt, sql`now()`)))
    // Longest overdue first: a long queue of waiting runs, each looked at
    // again every `QUEUE_CHECK_MS`, must not crowd out a silent runner.
    .orderBy(asc(runs.leaseExpiresAt))
    .limit(100);
  for (const { id } of expired) {
    await db().transaction(async (tx) => {
      // Check again under the lock: the runner may have renewed it meanwhile.
      const [run] = await tx
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.id, id),
            inArray(runs.status, ACTIVE_RUN_STATUSES),
            lt(runs.leaseExpiresAt, sql`now()`)
          )
        );
      if (!run) return;
      if (run.cancelRequested) {
        // The runner didn't acknowledge the cancel in time: worth knowing.
        if (run.attached) {
          await recordRunIssue(tx, {
            runId: run.id,
            sessionId: run.sessionId,
            attempt: run.dispatchAttempts,
            workerId: run.workerId,
            source: "backend",
            kind: "cancel_unacknowledged",
            message: "The runner didn't confirm the cancel in time; the run was closed anyway.",
            details: await runIssueContext(tx, run),
          });
        }
        await finishRun(tx, run, "cancelled");
      } else if (!run.workerId) {
        // Nothing has claimed it yet: every slot is busy or no worker is
        // up. Never a failure; the session says why it waits.
        await announceQueueNotice(tx, run);
      } else if (!run.attached) {
        // A worker claimed it but the runner never fetched its assignment.
        const why = "The worker claimed the run but its runner never fetched the assignment.";
        if (run.dispatchAttempts < MAX_DISPATCH_ATTEMPTS) {
          await requeueRunInTx(tx, run, { reason: why });
        } else {
          await finishRun(tx, run, "failed", "The sandbox didn't start.", {
            kind: "sandbox_not_started",
            details: { why },
          });
        }
      } else {
        // The case that used to leave nothing behind: say what was known last.
        const [worker] = run.workerId
          ? await tx
              .select({ lastSeenAt: workers.lastSeenAt })
              .from(workers)
              .where(eq(workers.id, run.workerId))
          : [];
        await finishRun(tx, run, "failed", "The runner stopped responding.", {
          kind: "lease_expired",
          details: {
            leaseMs: LEASE_MS,
            hint: leaseExpiryHint(run, worker ?? null, WORKER_LEASE_MS),
          },
        });
      }
    });
  }
}

/**
 * What failed a run, for its run issue: `kind` (default
 * `run_failed`), who noticed (default the backend) and anything the caller
 * knows beyond the run's own state.
 */
export type FailureIssue = {
  kind?: string;
  source?: RunIssueSource;
  details?: Record<string, unknown>;
};

/**
 * End a run that the caller has locked and found active. A failed run always
 * leaves a run issue, whichever path failed it.
 */
export async function finishRun(
  tx: Tx,
  run: RunRow,
  status: FinalStatus,
  error?: string,
  issue?: FailureIssue
): Promise<RunInfo> {
  await tx
    .update(runs)
    .set({ status, error: error ?? null, finishedAt: sql`now()` })
    .where(eq(runs.id, run.id));
  const result: RunInfo = {
    id: run.id,
    status,
    ...(error && { error }),
    trigger: run.trigger,
  };
  // Also finishes any of the run's messages still streaming (see the reducer).
  await appendEvents(tx, run.sessionId, [{ type: "run-updated", run: result }], run.id);
  // A chat session's run ending is a session event. The dispatcher skips
  // the sessions of subagents and workflows, so the runs a workflow itself
  // starts can never retrigger it.
  const [sessionRow] = await tx.select().from(sessions).where(eq(sessions.id, run.sessionId));
  if (status === "failed") {
    await recordRunIssue(tx, {
      runId: run.id,
      sessionId: run.sessionId,
      workspaceId: sessionRow?.workspaceId ?? null,
      attempt: run.dispatchAttempts,
      workerId: run.workerId,
      source: issue?.source ?? "backend",
      kind: issue?.kind ?? "run_failed",
      message: error ?? "The run failed.",
      details: {
        ...(await runIssueContext(tx, run)),
        sessionKind: sessionRow?.kind ?? null,
        ...issue?.details,
      },
    });
  }
  if (sessionRow?.kind === "chat" && sessionRow.workspaceId) {
    const { dispatchSessionEvents } = await import("./workflow-triggers.ts");
    await dispatchSessionEvents(tx, {
      workspaceId: sessionRow.workspaceId,
      session: sessionRow,
      event: { on: "run_finished", status, runId: run.id, error: error ?? null },
    });
  }
  if (status === "failed") {
    // The owner of the chat the run belongs to hears about it in their inbox.
    await notifyRunFailedInTx(tx, run, error);
  }
  // A finished chat (or task) turn's pushed branches can land on the default
  // branch by themselves (Workspace → Repositories).
  if (
    status === "completed" &&
    sessionRow &&
    sessionRow.workspaceId &&
    isManagerSessionKind(sessionRow.kind)
  ) {
    const { queueAutoMergeForSession } = await import("./pull-requests.ts");
    await queueAutoMergeForSession(tx, run.sessionId, sessionRow.workspaceId);
  }
  // A merge the run's agent claimed but didn't finish goes back to the queue: its run is over, so another merger can take it.
  {
    const { releaseMergeClaimsForSession } = await import("./pull-requests.ts");
    await releaseMergeClaimsForSession(tx, run.sessionId);
  }
  if (run.trigger === "subagent") {
    await finishSubagentRun(tx, run, status, error);
  }
  // A message someone wrote while this run worked starts its own run now: the session never sits idle with a queue. A
  // session that is archived, or whose manager can't run, keeps it, and the
  // sweeper's `reconcileQueuedMessages` starts it once it can.
  if (sessionRow && isManagerSessionKind(sessionRow.kind)) {
    await startNextQueuedMessage(tx, sessionRow);
  }
  if (sessionRow?.kind === "workflow") {
    // Unless more is to come in the session, its node ends and the workflow
    // advances in this same transaction. Dynamic import keeps the module cycle at bay.
    const { settleWorkflowSession } = await import("./workflow-runs.ts");
    await settleWorkflowSession(tx, sessionRow.id);
  }
  await signal(tx, { topic: `run:${run.id}`, type: "closed" });
  return result;
}

/**
 * `POST /api/runner/runs/:id/issues`: keep what the runner reports as a run
 * issue. Accepted for a closed run too: the runner often
 * learns something went wrong only when the backend says the run is over.
 */
export async function reportRunnerIssue(
  runId: string,
  token: string | null,
  report: RunIssueReport
): Promise<RunnerAccess<void>> {
  const run = await authorize(null, runId, token);
  if (!run) return { status: "not-found" };
  await recordReportedIssue(run, "runner", report);
  return { status: "ok", value: undefined };
}

/**
 * The run's row, inside `tx`: nothing else can change it until `tx` ends.
 */
export async function lockRun(tx: Tx, runId: string): Promise<RunRow | null> {
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
  return run ?? null;
}

/**
 * The run behind a runner request, if `token` is its run token. With a
 * transaction, the run's row is locked for the rest of it. An unclaimed run
 * has no token, so it answers 404.
 */
export async function authorize(tx: Tx | null, runId: string, token: string | null) {
  if (!token) return null;
  const run = tx
    ? await lockRun(tx, runId)
    : ((await db().select().from(runs).where(eq(runs.id, runId)))[0] ?? null);
  if (!run || !run.tokenHash) return null;
  const expected = Buffer.from(run.tokenHash, "hex");
  const actual = hashToken(token);
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? run : null;
}
