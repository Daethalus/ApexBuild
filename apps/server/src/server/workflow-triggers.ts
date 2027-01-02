// The four automatic workflow triggers: schedule, webhook, task and session
// events.
//
// A manual run starts when a member presses Run (`workflow-runs.ts`). The
// other kinds start runs on their own:
//
// - `schedule`: the run sweeper (`runs.ts`) calls `sweepScheduledWorkflows`
//   every second; a workflow is due when its `next_run_at` has passed. The
//   column is a denormalized copy of the trigger node, rewritten on save. The
//   trigger's `overlap` says what happens while an earlier run is still going.
// - `webhook`: an external caller POSTs to `/api/hooks/workflows/:id/:secret`.
//   Only the SHA-256 of the secret is stored; the plaintext is returned once,
//   when the link is created or rotated.
// - `task_event`: `tasks-store.ts` calls `dispatchTaskEvents` inside the
//   transaction that writes the task change, so a trigger can never see a
//   change that didn't commit (and vice versa).
// - `session_event`: `sessions-store.ts` and `runs.ts` call
//   `dispatchSessionEvents` the same way, inside the transaction that wrote the
//   session change. Only chat sessions fire events, so a workflow's own
//   transcript can never retrigger it.
//
// Every automatic start goes through `startTriggeredWorkflow`, which records a
// failed run instead of throwing when the graph or one of its agents can't run,
// so the failure is visible on the runs screen.
//
// A workflow turned off (`workflows.active = false`) fires none of these: the
// sweeper and the event dispatchers skip inactive rows, and the webhook answers
// 409 instead of starting a run. A member can still press Run.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { and, desc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";

import {
  DEFAULT_SCHEDULE_OVERLAP,
  describeWorkflowTrigger,
  isWorkflowTriggerKind,
  MAX_WEBHOOK_BODY_CHARS,
  nextScheduledRunAt,
  parseWorkflowGraph,
  sessionEventMatches,
  taskEventMatches,
  type TaskEvent,
  type WorkflowGraph,
  type WorkflowSessionEvent,
  type WorkflowSessionEventConfig,
  type WorkflowSessionPayload,
  type WorkflowTaskEventConfig,
  type WorkflowTaskPayload,
  type WorkflowTriggerConfig,
  type WorkflowTriggerPayload,
  workflowTriggerNode,
  workflowWebhookPath,
} from "@apex/protocol/workflows";
import type { TaskActor } from "@apex/protocol/tasks";
import { taskPriorityLabel, taskStatusLabel } from "@apex/protocol/tasks";

import { db, isUuid, type Tx } from "./db/index.ts";
import {
  type SessionRow,
  sessions,
  taskLabels,
  type TaskRow,
  users,
  workflowRunNodes,
  workflowRuns,
  workflows,
} from "./db/schema.ts";
import {
  logLine,
  recordFailedWorkflowRun,
  startTriggeredWorkflow,
  WorkflowError,
} from "./workflow-runs.ts";

/** Longest secret hint kept; enough to tell links apart, not to use one. */
const SECRET_HINT_CHARS = 12;
/** Due schedules handled per sweeper tick. */
const MAX_DUE_PER_SWEEP = 20;

/** The trigger config of a stored graph, or null when it can't be read. */
export function triggerConfigOf(graph: WorkflowGraph): WorkflowTriggerConfig | null {
  const parsed = parseWorkflowGraph(graph);
  if (!parsed.ok) return null;
  const config = workflowTriggerNode(parsed.graph)?.config;
  return config ? (config as WorkflowTriggerConfig) : null;
}

// ---------------------------------------------------------------------------
// Webhook secrets
// ---------------------------------------------------------------------------

const hashSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");

/**
 * A fresh webhook secret: `wfh_` plus 32 random bytes, URL-safe. It is
 * returned to the caller once and only its hash is stored.
 */
const newWebhookSecret = () => `wfh_${randomBytes(32).toString("base64url")}`;

/** Whether `given` is the secret behind `storedHash`, in constant time. */
function secretMatches(storedHash: string, given: string): boolean {
  const expected = Buffer.from(storedHash, "hex");
  const actual = Buffer.from(hashSecret(given), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export type CreatedWebhookSecret = {
  secret: string;
  hint: string;
  createdAt: string;
  path: string;
};

/**
 * Create a new webhook secret for a workflow whose trigger is a webhook,
 * replacing any previous one. `null` when there is no such workflow; throws a
 * `WorkflowError` (409) when the workflow's trigger isn't a webhook.
 */
export async function rotateWorkflowWebhookSecret(
  workflowId: string,
  workspaceId: string
): Promise<CreatedWebhookSecret | null> {
  if (!isUuid(workflowId)) return null;
  const secret = newWebhookSecret();
  const now = new Date();
  const [row] = await db()
    .update(workflows)
    .set({
      webhookSecretHash: hashSecret(secret),
      webhookSecretHint: secret.slice(0, SECRET_HINT_CHARS),
      webhookSecretCreatedAt: now,
    })
    .where(
      and(
        eq(workflows.id, workflowId),
        eq(workflows.workspaceId, workspaceId),
        eq(workflows.triggerKind, "webhook")
      )
    )
    .returning({ id: workflows.id });
  if (row) {
    return {
      secret,
      hint: secret.slice(0, SECRET_HINT_CHARS),
      createdAt: now.toISOString(),
      path: workflowWebhookPath(workflowId),
    };
  }
  const [workflow] = await db()
    .select({ id: workflows.id, triggerKind: workflows.triggerKind })
    .from(workflows)
    .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, workspaceId)));
  if (!workflow) return null;
  throw new WorkflowError("Switch the trigger to Webhook and save the workflow first.", 409);
}

/** Remove a workflow's webhook secret, so its old link stops working. */
export async function revokeWorkflowWebhookSecret(
  workflowId: string,
  workspaceId: string
): Promise<boolean> {
  if (!isUuid(workflowId)) return false;
  const rows = await db()
    .update(workflows)
    .set({
      webhookSecretHash: null,
      webhookSecretHint: null,
      webhookSecretCreatedAt: null,
    })
    .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, workspaceId)))
    .returning({ id: workflows.id });
  return rows.length > 0;
}

/** A JSON error response, shaped like the rest of the API. */
const jsonError = (error: string, status: number) => Response.json({ error }, { status });

/** The headers a webhook payload carries: useful ones, secrets stripped. */
function payloadHeaders(request: Request): Record<string, string> {
  const kept: Record<string, string> = {};
  let count = 0;
  for (const [name, value] of request.headers) {
    if (name === "authorization" || name === "cookie" || name === "x-apex-secret") continue;
    if (++count > 30) break;
    kept[name] = value.slice(0, 300);
  }
  return kept;
}

/** Parse a webhook body as JSON when it looks like JSON, else keep the text. */
function parseWebhookBody(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
}

/** Read at most `max` characters from the request body; null when it is longer. */
async function readBoundedText(request: Request, max: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
  }
  return text + decoder.decode();
}

/**
 * Handle `POST /api/hooks/workflows/:id/:secret` (and the header-authenticated
 * variant). Authenticates the secret, reads a bounded body, starts a run with
 * the request as the trigger's output and answers 202 with the run. A run that
 * couldn't start is still recorded (status `failed`) and returned as such.
 */
export async function handleWorkflowWebhook(
  workflowId: string,
  secret: string | null,
  request: Request
): Promise<Response> {
  if (!isUuid(workflowId) || !secret) return jsonError("Webhook not found", 404);
  const [workflow] = await db()
    .select()
    .from(workflows)
    .where(eq(workflows.id, workflowId));
  if (!workflow || workflow.triggerKind !== "webhook" || !workflow.webhookSecretHash) {
    return jsonError("Webhook not found", 404);
  }
  if (!secretMatches(workflow.webhookSecretHash, secret)) {
    return jsonError("The webhook secret is not valid.", 401);
  }
  if (!workflow.active) {
    return jsonError("This workflow is turned off; its webhook can't start runs.", 409);
  }

  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BODY_CHARS) {
    return jsonError(`The body is larger than ${MAX_WEBHOOK_BODY_CHARS} characters.`, 413);
  }
  const text = await readBoundedText(request, MAX_WEBHOOK_BODY_CHARS);
  if (text === null) {
    return jsonError(`The body is larger than ${MAX_WEBHOOK_BODY_CHARS} characters.`, 413);
  }

  const now = new Date();
  const payload: WorkflowTriggerPayload = {
    trigger: "webhook",
    at: now.toISOString(),
    webhook: { body: parseWebhookBody(text), headers: payloadHeaders(request) },
  };
  const run = await db().transaction((tx) =>
    startTriggeredWorkflow(tx, workflow, {
      trigger: "webhook",
      userId: null,
      input: JSON.stringify(payload, null, 2),
      source: "webhook call",
    })
  );
  return Response.json({ run }, { status: 202 });
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

/**
 * Start every scheduled workflow whose `next_run_at` has passed. Called once
 * per second by the run sweeper: each workflow is
 * locked with `skipLocked`, so several instances can sweep at the same time.
 *
 * What a due workflow does while a run of it is still going is its trigger's
 * `overlap`: start as soon as that run ends, skip to the next instant, or start
 * in parallel.
 */
export async function sweepScheduledWorkflows(): Promise<void> {
  const due = await db()
    .select({ id: workflows.id })
    .from(workflows)
    .where(
      and(
        eq(workflows.active, true),
        eq(workflows.triggerKind, "schedule"),
        isNotNull(workflows.nextRunAt),
        lte(workflows.nextRunAt, sql`now()`)
      )
    )
    .limit(MAX_DUE_PER_SWEEP);
  for (const { id } of due) {
    try {
      await db().transaction((tx) => fireScheduledWorkflow(tx, id));
    } catch (err) {
      console.error(`[workflows] Scheduled run of ${id} failed:`, err);
    }
  }
}

async function fireScheduledWorkflow(tx: Tx, workflowId: string): Promise<void> {
  const [workflow] = await tx
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.active, true),
        eq(workflows.id, workflowId),
        eq(workflows.triggerKind, "schedule"),
        isNotNull(workflows.nextRunAt),
        lte(workflows.nextRunAt, sql`now()`)
      )
    );
  if (!workflow || !workflow.nextRunAt) return;

  const parsed = parseWorkflowGraph(workflow.graph);
  const trigger = parsed.ok ? workflowTriggerNode(parsed.graph) : undefined;
  if (!parsed.ok || !trigger || trigger.config.kind !== "schedule") {
    const error = parsed.ok
      ? "This workflow's trigger is no longer a schedule."
      : "This workflow's graph is invalid.";
    await tx
      .update(workflows)
      .set({
        nextRunAt: null,
        ...(trigger && isWorkflowTriggerKind(trigger.config.kind)
          ? { triggerKind: trigger.config.kind }
          : {}),
      })
      .where(eq(workflows.id, workflow.id));
    await recordFailedWorkflowRun(tx, workflow, "schedule", error);
    return;
  }
  const config = trigger.config;

  const dueAt = workflow.nextRunAt;
  const now = new Date();
  const overlap = config.overlap ?? DEFAULT_SCHEDULE_OVERLAP;
  const [active] =
    overlap === "allow"
      ? []
      : await tx
          .select({ id: workflowRuns.id, createdAt: workflowRuns.createdAt })
          .from(workflowRuns)
          .where(and(eq(workflowRuns.workflowId, workflow.id), eq(workflowRuns.status, "running")))
          .orderBy(desc(workflowRuns.createdAt))
          .limit(1);
  // Queued: leave it due and try again on the next tick, so a burst of missed
  // intervals doesn't pile up runs behind a slow agent.
  if (active && overlap === "queue") return;

  await tx
    .update(workflows)
    .set({ nextRunAt: nextScheduledRunAt(config, now, dueAt) })
    .where(eq(workflows.id, workflow.id));

  if (active) {
    // Said once per run, at the first instant it blocks: a short interval would
    // fill a long run's log.
    if (dueAt.getTime() - config.everyMinutes * 60_000 <= active.createdAt.getTime()) {
      await logLine(
        tx,
        active.id,
        null,
        "info",
        "Scheduled run skipped: this run was still going. The schedule starts no run until it ends."
      );
    }
    return;
  }

  const payload: WorkflowTriggerPayload = {
    trigger: "schedule",
    at: now.toISOString(),
    schedule: {
      everyMinutes: config.everyMinutes,
      scheduledFor: dueAt.toISOString(),
    },
  };
  await startTriggeredWorkflow(tx, workflow, {
    trigger: "schedule",
    userId: null,
    input: JSON.stringify(payload, null, 2),
    source: `schedule · ${describeWorkflowTrigger(config)}`,
  });
}

// ---------------------------------------------------------------------------
// Task events
// ---------------------------------------------------------------------------

/** What the task dispatcher knows about the change it just wrote. */
export type TaskEventDispatch = {
  workspaceId: string;
  /** The task as it is after the change. */
  task: TaskRow;
  event: TaskEvent;
  /** Who made the change. */
  actor: TaskActor;
};

/** A one-line description of a task event, for run logs. */
function describeTaskEvent(event: TaskEvent): string {
  switch (event.on) {
    case "created":
      return "task created";
    case "status_changed":
      return `status ${taskStatusLabel(event.from)} → ${taskStatusLabel(event.to)}`;
    case "completed":
      return `task completed (was ${taskStatusLabel(event.from)})`;
    case "reopened":
      return `task reopened (${taskStatusLabel(event.from)} → ${taskStatusLabel(event.to)})`;
    case "comment_added":
      return `comment by ${event.by}`;
    case "assigned":
      return `assignee ${event.from?.name ?? "none"} → ${event.to?.name ?? "none"}`;
    case "priority_changed":
      return `priority ${taskPriorityLabel(event.from)} → ${taskPriorityLabel(event.to)}`;
    case "label_added":
      return `label "${event.label.name}" added`;
  }
}

/**
 * The task as a trigger payload shows it, with the names of its assignee (a
 * member) and labels.
 */
async function taskPayload(tx: Tx, task: TaskRow): Promise<WorkflowTaskPayload> {
  let assignee: { id: string; name: string } | null = null;
  if (task.assigneeUserId) {
    const [user] = await tx
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(eq(users.id, task.assigneeUserId));
    assignee = user ? { id: user.id, name: user.name.trim() || user.email.split("@")[0] || user.email } : null;
  }
  const labelRows = task.labelIds.length
    ? await tx
        .select({ id: taskLabels.id, name: taskLabels.name })
        .from(taskLabels)
        .where(inArray(taskLabels.id, task.labelIds))
    : [];
  const labelNames = new Map(labelRows.map((label) => [label.id, label.name]));
  return {
    id: task.id,
    number: task.number,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    assignee,
    labels: task.labelIds.flatMap((id) => labelNames.get(id) ?? []),
    createdAt: task.createdAt.toISOString(),
    completedAt: task.completedAt?.toISOString() ?? null,
  };
}

/**
 * Whether an agent works for a node of this workflow: in the node's session,
 * or in that of a subagent the node started (a self-retrigger guard).
 */
async function worksForWorkflow(tx: Tx, sessionId: string, workflowId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: workflowRunNodes.workflowRunId })
    .from(sessions)
    .innerJoin(
      workflowRunNodes,
      sql`${workflowRunNodes.sessionId} in (${sessions.id}, ${sessions.parentSessionId})`
    )
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowRunNodes.workflowRunId))
    .where(and(eq(sessions.id, sessionId), eq(workflowRuns.workflowId, workflowId)))
    .limit(1);
  return !!row;
}

/**
 * Start every task-event workflow that watches for `dispatch.event`, inside
 * the transaction that wrote the change. A workflow is not fired by the agents
 * of its own nodes or their subagents, so an agent that moves tasks around
 * can't retrigger the workflow it is part of.
 */
export async function dispatchTaskEvents(tx: Tx, dispatch: TaskEventDispatch): Promise<void> {
  const candidates = await tx
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.workspaceId, dispatch.workspaceId),
        eq(workflows.active, true),
        eq(workflows.triggerKind, "task_event")
      )
    );
  if (!candidates.length) return;

  const at = new Date().toISOString();
  const task = await taskPayload(tx, dispatch.task);
  type PayloadActor = NonNullable<WorkflowTriggerPayload["task"]>["actor"];
  const actor: PayloadActor =
    dispatch.actor.kind === "user"
      ? { kind: "user" }
      : {
          kind: "agent",
          id: dispatch.actor.agent.id,
          name: dispatch.actor.agent.name,
        };

  for (const workflow of candidates) {
    const parsed = parseWorkflowGraph(workflow.graph);
    if (!parsed.ok) continue;
    const trigger = workflowTriggerNode(parsed.graph);
    if (!trigger || trigger.config.kind !== "task_event") continue;
    const config: WorkflowTaskEventConfig = trigger.config;
    if (!taskEventMatches(config, dispatch.event)) continue;

    // Don't let an agent's own task edit retrigger the workflow it runs in.
    if (
      dispatch.actor.kind === "agent" &&
      (await worksForWorkflow(tx, dispatch.actor.sessionId, workflow.id))
    ) {
      continue;
    }

    const payload: WorkflowTriggerPayload = {
      trigger: "task_event",
      at,
      task: { event: dispatch.event, task, actor },
    };
    await startTriggeredWorkflow(tx, workflow, {
      trigger: "task_event",
      userId: null,
      input: JSON.stringify(payload, null, 2),
      source: `task #${dispatch.task.number} · ${describeTaskEvent(dispatch.event)}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Session events
// ---------------------------------------------------------------------------

/** What the session dispatcher knows about the change it just wrote. */
export type SessionEventDispatch = {
  workspaceId: string;
  /**
   * The chat session as it stands after the change (as it was, for a
   * delete). A non-chat session is ignored: those of subagents and
   * workflows aren't anyone's chat, and skipping them is what keeps a
   * workflow's own runs from retriggering it.
   */
  session: SessionRow;
  event: WorkflowSessionEvent;
};

/** A one-line description of a session event, for run logs. */
function describeSessionEvent(event: WorkflowSessionEvent): string {
  switch (event.on) {
    case "created":
      return "session created";
    case "prompt_sent":
      return "prompt sent";
    case "run_finished":
      return `run ${event.status}`;
    case "archived":
      return "session archived";
    case "unarchived":
      return "session restored";
    case "deleted":
      return "session deleted";
  }
}

/** The session as a trigger payload shows it, with its owner's name. */
async function sessionPayload(tx: Tx, session: SessionRow): Promise<WorkflowSessionPayload> {
  let owner: { id: string; name: string } | null = null;
  if (session.userId) {
    const [user] = await tx
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(eq(users.id, session.userId));
    owner = user ?? null;
  }
  return {
    id: session.id,
    title: session.title,
    kind: "chat",
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
    archivedAt: session.archivedAt?.toISOString() ?? null,
    owner,
  };
}

/**
 * Start every session-event workflow that watches for `dispatch.event`, inside
 * the transaction that wrote the change. Only chat sessions carry events, so
 * the prompts a workflow's own agents write can never retrigger it.
 */
export async function dispatchSessionEvents(tx: Tx, dispatch: SessionEventDispatch): Promise<void> {
  if (dispatch.session.kind !== "chat") return;
  const candidates = await tx
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.workspaceId, dispatch.workspaceId),
        eq(workflows.active, true),
        eq(workflows.triggerKind, "session_event")
      )
    );
  if (!candidates.length) return;

  const at = new Date().toISOString();
  const session = await sessionPayload(tx, dispatch.session);

  for (const workflow of candidates) {
    const parsed = parseWorkflowGraph(workflow.graph);
    if (!parsed.ok) continue;
    const trigger = workflowTriggerNode(parsed.graph);
    if (!trigger || trigger.config.kind !== "session_event") continue;
    const config: WorkflowSessionEventConfig = trigger.config;
    if (!sessionEventMatches(config, dispatch.event)) continue;

    const payload: WorkflowTriggerPayload = {
      trigger: "session_event",
      at,
      session: { event: dispatch.event, session },
    };
    await startTriggeredWorkflow(tx, workflow, {
      trigger: "session_event",
      userId: null,
      input: JSON.stringify(payload, null, 2),
      source: `session "${session.title}" · ${describeSessionEvent(dispatch.event)}`,
    });
  }
}
