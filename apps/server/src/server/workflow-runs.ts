// The workflow engine: it executes a graph node by node from the backend.
//
// Agent nodes are ordinary runs: the engine queues them through the same
// `runs` table workers claim from, and the runner in the sandbox answers. The
// graph advances inside the transaction that ends each agent run (`finishRun`
// calls `onAgentRunFinished`), so a worker's own commit moves the workflow on:
// no engine process, and a crash can't leave a finished node stranded.
// `sweepWorkflowRuns` reconciles anything a lost commit could still leave
// behind.
//
// Node execution is a dispatch on `config.kind` (`startNode`). Agent nodes go
// through the run queue. Output nodes need no sandbox: an inbox notification
// commits with the advance, a webhook is called after the commit and continues
// the run when it has answered. Future kinds plug into the same switch.
//
// A run starts with `startWorkflowRunInTx`. A member's Run press calls
// `startWorkflowRun`; the automatic triggers (schedule, webhook, task events)
// live in `workflow-triggers.ts` and pass the event payload as the trigger
// node's output.
//
// Prompt variables (`{{Node name.output}}`, or one JSON value of it with a
// path: `{{Webhook trigger.output.webhook.body.email}}`) are filled in when an
// agent node starts, from the outputs its completed ancestors recorded; the
// validator guarantees every variable names one. A path that finds nothing in
// the output fills in as nothing and is named on the node's start log line.
// The rendered prompt is kept on the node row (`input`) so the run screen
// shows what the agent actually got.
// Output nodes render their templates the same way, and keep what they
// delivered as their `input`.
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gt } from "drizzle-orm";

import type { RunStatus } from "@apex/protocol/sessions";
import {
  describeWorkflowOutput,
  findWorkflowVariables,
  MAX_WORKFLOW_LOG_CHARS,
  parseWorkflowGraph,
  renderWorkflowPrompt,
  WORKFLOW_OUTPUT_FIELD,
  type WorkflowAgentConfig,
  type WorkflowGraph,
  type WorkflowLogEntry,
  type WorkflowNode,
  type WorkflowNodeRun,
  type WorkflowNodeRunStatus,
  type WorkflowOutputConfig,
  type WorkflowOutputWebhookConfig,
  type WorkflowRunDetail,
  type WorkflowRunSummary,
  type WorkflowStartOptions,
  type WorkflowTriggerKind,
  workflowNameKey,
  workflowTriggerNode,
} from "@apex/protocol/workflows";

import { afterCommit, db, isUuid, type Tx } from "./db/index.ts";
import {
  type RunRow,
  runs,
  sessions,
  type WorkflowRow,
  workflowRunLogs,
  workflowRunNodes,
  workflowRuns,
  type WorkflowRunLogRow,
  type WorkflowRunNodeRow,
  type WorkflowRunRow,
  workflows,
} from "./db/schema.ts";
import { agentForRun } from "./agents-store.ts";
import { workflowEnvironment } from "./agent-environment.ts";
import { deliverWorkflowNotification } from "./inbox-produce.ts";
import { loadMessages, newMessageId } from "./sessions-store.ts";
import { cancelRun, queueRun } from "./runs.ts";

/** Most log lines returned by one run read. */
const MAX_LOG_PAGE = 500;
/** Longest node error kept, like a dispatch reason. */
const MAX_REASON_CHARS = 300;
/** Runs the sweeper reconciles per tick. */
const SWEEP_LIMIT = 50;
/** How long a webhook output node's call may take, all in. */
const WEBHOOK_OUTPUT_TIMEOUT_MS = 10_000;
/** Characters of a webhook call's answer kept as the node's output. */
const MAX_WEBHOOK_RESPONSE_CHARS = 4_000;

/** A bad workflow request. `status` is the HTTP status a route should use. */
export class WorkflowError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "WorkflowError";
  }
}

export const toWorkflowRunSummary = (row: WorkflowRunRow): WorkflowRunSummary => ({
  id: row.id,
  workflowId: row.workflowId,
  status: row.status,
  trigger: row.trigger,
  startedAt: row.createdAt.toISOString(),
  finishedAt: row.finishedAt?.toISOString() ?? null,
  error: row.error,
});

export const toWorkflowNodeRun = (row: WorkflowRunNodeRow): WorkflowNodeRun => ({
  nodeId: row.nodeId,
  name: row.name,
  kind: row.kind,
  status: row.status,
  startedAt: row.startedAt?.toISOString() ?? null,
  finishedAt: row.finishedAt?.toISOString() ?? null,
  runId: row.runId,
  sessionId: row.sessionId,
  agentId: row.agentId,
  agentName: row.agentName,
  input: row.input,
  output: row.output,
  error: row.error,
});

const toLogEntry = (row: WorkflowRunLogRow): WorkflowLogEntry => ({
  id: row.id,
  nodeId: row.nodeId,
  level: row.level,
  message: row.message,
  at: row.createdAt.toISOString(),
});

const isTerminalNodeStatus = (status: WorkflowNodeRunStatus) =>
  status === "completed" || status === "failed" || status === "cancelled";

/** One line, at most `MAX_REASON_CHARS`, or `null`. */
function cleanReason(reason: string | undefined | null): string | null {
  const line = reason?.replace(/\s+/g, " ").trim();
  if (!line) return null;
  return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS - 1)}…` : line;
}

/**
 * Append one log line to a run. Whitespace is collapsed to one line and the
 * text is capped at the protocol's `MAX_WORKFLOW_LOG_CHARS`.
 */
export async function logLine(
  tx: Tx,
  workflowRunId: string,
  nodeId: string | null,
  level: "info" | "error",
  message: string
): Promise<void> {
  const line = message.replace(/\s+/g, " ").trim().slice(0, MAX_WORKFLOW_LOG_CHARS);
  if (!line) return;
  await tx.insert(workflowRunLogs).values({ workflowRunId, nodeId, level, message: line });
}

/**
 * Start a workflow manually: a member pressed Run. Every agent node is
 * resolved up front, so a workflow with an agent that can't run is refused
 * instead of starting a doomed run. The trigger node completes here;
 * `advanceWorkflowRun` starts the nodes wired to it.
 */
export async function startWorkflowRun(
  workflowId: string,
  workspaceId: string,
  userId: string
): Promise<WorkflowRunSummary> {
  if (!isUuid(workflowId)) throw new WorkflowError("Workflow not found", 404);
  return db().transaction(async (tx) => {
    const [workflow] = await tx
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, workspaceId)));
    if (!workflow) throw new WorkflowError("Workflow not found", 404);
    return startWorkflowRunInTx(tx, workflow, {
      trigger: "manual",
      userId,
      source: "manual trigger",
    });
  });
}

/**
 * Start a run inside an existing transaction. Throws `WorkflowError` when the
 * graph or one of its agents can't run — always before anything is written,
 * so a caller can catch it and record a failed run instead
 * (`startTriggeredWorkflow`). The trigger node is completed with
 * `options.input` as its output, so later prompts can read the event that
 * started the run.
 */
export async function startWorkflowRunInTx(
  tx: Tx,
  workflow: WorkflowRow,
  options: WorkflowStartOptions
): Promise<WorkflowRunSummary> {
  const parsed = parseWorkflowGraph(workflow.graph);
  if (!parsed.ok) {
    // Say why: a graph saved before a rule existed (a variable path, say)
    // fails here, and the reason tells the author what to change.
    throw new WorkflowError(
      `This workflow's graph is invalid: ${parsed.error} Edit it and try again.`,
      409
    );
  }
  const graph = parsed.graph;

  // A workflow runs as its executor: their agents,
  // with their model secrets. Without one (their account was deleted) an
  // agent node has nobody to run as.
  const hasAgents = graph.nodes.some((node) => node.config.kind === "agent");
  if (hasAgents && !workflow.executorId) {
    throw new WorkflowError(
      "This workflow has no executor: the member it ran as is gone. An admin takes it over in the editor, then picks their agents.",
      409
    );
  }
  for (const node of graph.nodes) {
    if (node.config.kind !== "agent") continue;
    const resolved = await agentForRun(tx, node.config.agentId, {
      workspaceId: workflow.workspaceId,
      userId: workflow.executorId!,
    });
    if (!resolved.ok) {
      throw new WorkflowError(`Node "${node.name}": ${resolved.error}`, 409);
    }
  }

  const trigger = workflowTriggerNode(graph)!;
  const runId = `wfr-${randomUUID()}`;
  const now = new Date();
  await tx.insert(workflowRuns).values({
    id: runId,
    workflowId: workflow.id,
    status: "running",
    trigger: options.trigger,
    graph,
    startedBy: options.userId,
  });
  await tx.insert(workflowRunNodes).values(
    graph.nodes.map((node) => {
      const start = node.id === trigger.id;
      return {
        workflowRunId: runId,
        nodeId: node.id,
        name: node.name,
        kind: node.config.kind,
        status: (start ? "completed" : "pending") as WorkflowNodeRunStatus,
        ...(start
          ? { output: options.input ?? null, startedAt: now, finishedAt: now }
          : {}),
      };
    })
  );

  await logLine(tx, runId, null, "info", `Workflow started · ${options.source}`);
  await logLine(tx, runId, trigger.id, "info", `${trigger.name} completed · ${options.source}`);

  await advanceWorkflowRun(tx, runId);

  const [run] = await tx.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
  return toWorkflowRunSummary(run);
}

/**
 * Start a run for a trigger that has no member waiting for the answer. A
 * `WorkflowError` (an agent was deleted, the graph is invalid) is recorded as
 * a failed run, so the failure is visible on the runs screen instead of only
 * in a server log. Any other error propagates: the transaction is then
 * rolled back.
 */
export async function startTriggeredWorkflow(
  tx: Tx,
  workflow: WorkflowRow,
  options: WorkflowStartOptions
): Promise<WorkflowRunSummary> {
  try {
    return await startWorkflowRunInTx(tx, workflow, options);
  } catch (err) {
    if (!(err instanceof WorkflowError)) throw err;
    return recordFailedWorkflowRun(tx, workflow, options.trigger, err.message);
  }
}

/** Write a failed run row for a start that never got going. */
export async function recordFailedWorkflowRun(
  tx: Tx,
  workflow: WorkflowRow,
  trigger: WorkflowTriggerKind,
  error: string
): Promise<WorkflowRunSummary> {
  const runId = `wfr-${randomUUID()}`;
  const now = new Date();
  const parsed = parseWorkflowGraph(workflow.graph);
  const graph: WorkflowGraph = parsed.ok ? parsed.graph : { nodes: [], edges: [] };
  const message = cleanReason(error) ?? "The workflow couldn't start.";
  await tx.insert(workflowRuns).values({
    id: runId,
    workflowId: workflow.id,
    status: "failed",
    trigger,
    graph,
    startedBy: null,
    error: message,
    createdAt: now,
    finishedAt: now,
  });
  await logLine(tx, runId, null, "error", `Workflow couldn't start: ${message}`);
  return {
    id: runId,
    workflowId: workflow.id,
    status: "failed",
    trigger,
    startedAt: now.toISOString(),
    finishedAt: now.toISOString(),
    error: message,
  };
}

/**
 * Continue a running workflow: skip nodes behind a failed/cancelled
 * predecessor, start every node whose predecessors all completed, and finish
 * the run once nothing is pending or running. Idempotent; the workflow run
 * row's lock serializes concurrent callers (a finish hook, a cancel, the
 * sweeper).
 */
export async function advanceWorkflowRun(tx: Tx, workflowRunId: string): Promise<void> {
  const [run] = await tx
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.id, workflowRunId));
  if (!run || run.status !== "running") return;

  const [workflow] = await tx.select().from(workflows).where(eq(workflows.id, run.workflowId));
  if (!workflow) {
    await finishWorkflowRun(tx, run, "failed", "The workflow was deleted.");
    return;
  }

  // Node rows are read and updated without a lock: a finish hook holds its
  // node row while it waits for this workflow run row, so locking nodes here
  // would close a deadlock cycle. The workflow run row serializes every
  // writer, and hooks only ever touch the node they own.
  const rows = await tx
    .select()
    .from(workflowRunNodes)
    .where(eq(workflowRunNodes.workflowRunId, workflowRunId));
  const rowOf = (nodeId: string) => rows.find((row) => row.nodeId === nodeId);
  const predecessors = new Map<string, string[]>();
  for (const edge of run.graph.edges) {
    predecessors.set(edge.to, [...(predecessors.get(edge.to) ?? []), edge.from]);
  }
  const nodes = new Map(run.graph.nodes.map((node) => [node.id, node]));

  // (a) Cascade: a pending node behind a predecessor that ended without
  // completing can never run. Repeat until no more nodes are skipped, so a
  // chain of skips settles in one advance.
  for (let changed = true; changed; ) {
    changed = false;
    for (const row of rows) {
      if (row.status !== "pending") continue;
      const blocking = (predecessors.get(row.nodeId) ?? [])
        .map(rowOf)
        .find((pred) => pred && isTerminalNodeStatus(pred.status) && pred.status !== "completed");
      if (!blocking) continue;
      const now = new Date();
      await tx
        .update(workflowRunNodes)
        .set({ status: "cancelled", finishedAt: now })
        .where(
          and(
            eq(workflowRunNodes.workflowRunId, workflowRunId),
            eq(workflowRunNodes.nodeId, row.nodeId)
          )
        );
      row.status = "cancelled";
      row.finishedAt = now;
      await logLine(
        tx,
        workflowRunId,
        row.nodeId,
        "info",
        `${row.name} skipped after ${blocking.name} ${blocking.status}`
      );
      changed = true;
    }
  }

  // (b) Ready nodes: every predecessor completed. A node that can't start is
  // marked failed; its siblings still start.
  for (const row of rows) {
    if (row.status !== "pending") continue;
    const ready = (predecessors.get(row.nodeId) ?? []).every(
      (nodeId) => rowOf(nodeId)?.status === "completed"
    );
    if (!ready) continue;
    const node = nodes.get(row.nodeId);
    if (!node) {
      await failNode(tx, workflowRunId, row, "This node is not in the run's graph.");
      continue;
    }
    await startNode(tx, { run, workflow, node, row, rows });
  }

  // (c) Finish when nothing can still change.
  if (rows.some((row) => row.status === "pending" || row.status === "running")) return;
  const failed = rows.find((row) => row.status === "failed");
  if (failed) {
    const error =
      cleanReason([failed.name, failed.error].filter(Boolean).join(": ")) ||
      `${failed.name} failed.`;
    await finishWorkflowRun(tx, run, "failed", error);
    return;
  }
  await finishWorkflowRun(tx, run, "completed", null);
}

/**
 * Execute one node. The switch on `config.kind` is the seam node kinds plug
 * into: sandbox kinds queue a run like `agent` does, kinds that don't need
 * one (the `output` deliveries) record their result as the node's output; `advanceWorkflowRun` finishes the run when all have ended.
 */
type NodeContext = {
  run: WorkflowRunRow;
  workflow: WorkflowRow;
  node: WorkflowNode;
  row: WorkflowRunNodeRow;
  /** Every node row of the run, for the outputs variables read. */
  rows: WorkflowRunNodeRow[];
};

async function startNode(tx: Tx, ctx: NodeContext): Promise<void> {
  switch (ctx.node.config.kind) {
    case "agent":
      await startAgentNode(tx, { ...ctx, config: ctx.node.config });
      return;
    case "output":
      await startOutputNode(tx, { ...ctx, config: ctx.node.config });
      return;
    default:
      await failNode(tx, ctx.run.id, ctx.row, `unknown node kind "${ctx.node.config.kind}"`);
  }
}

/** Queue the agent run behind one agent node, then mark the node running. */
async function startAgentNode(
  tx: Tx,
  ctx: NodeContext & { config: WorkflowAgentConfig }
): Promise<void> {
  const executorId = ctx.workflow.executorId;
  if (!executorId) {
    await failNode(tx, ctx.run.id, ctx.row, "The workflow has no executor any more: nobody to run its agents as.");
    return;
  }
  const resolved = await agentForRun(tx, ctx.config.agentId, {
    workspaceId: ctx.workflow.workspaceId,
    userId: executorId,
  });
  if (!resolved.ok) {
    await failNode(tx, ctx.run.id, ctx.row, resolved.error);
    return;
  }
  const agent = resolved.agent;

  // The node's conversation is its own session, like a subagent's: it shows
  // up in the run's links and `GET /api/sessions/:id` reads it, but it is not
  // a chat, so it can't be written to from the chat API. It is the
  // executor's: its run gets their model secrets. Every member may read it
  // (`readableBy`), whoever pressed Run.
  const [session] = await tx
    .insert(sessions)
    .values({
      workspaceId: ctx.workflow.workspaceId,
      userId: executorId,
      title: `${ctx.workflow.name} · ${ctx.node.name}`.slice(0, 200),
      kind: "workflow",
      agentId: agent.id,
    })
    .returning();

  const { prompt, reads, missing } = renderNodePrompt(
    ctx.run.graph,
    ctx.config.prompt,
    ctx.rows
  );
  const run = await queueRun(tx, {
    session,
    prompt,
    events: [
      { type: "message-added", message: { id: newMessageId(), role: "user", versions: [prompt] } },
    ],
    agent,
    role: "manager",
    trigger: "workflow",
    environment: workflowEnvironment({ workflow: ctx.workflow.name, node: ctx.node.name }),
    // A workflow node has no platform tools: its work is its reply.
    tools: [],
  });

  const now = new Date();
  await tx
    .update(workflowRunNodes)
    .set({
      status: "running",
      runId: run.id,
      sessionId: session.id,
      agentId: agent.id,
      agentName: agent.name,
      input: prompt,
      startedAt: now,
    })
    .where(
      and(
        eq(workflowRunNodes.workflowRunId, ctx.run.id),
        eq(workflowRunNodes.nodeId, ctx.node.id)
      )
    );
  ctx.row.status = "running";
  ctx.row.runId = run.id;
  ctx.row.sessionId = session.id;
  ctx.row.agentId = agent.id;
  ctx.row.agentName = agent.name;
  ctx.row.input = prompt;
  ctx.row.startedAt = now;
  await logLine(
    tx,
    ctx.run.id,
    ctx.node.id,
    "info",
    `${ctx.node.name} started · agent ${agent.name}` + readsNote(reads, missing)
  );
}

/**
 * Execute one output node: render its templates from the outputs of the
 * nodes that ran before it (the same `{{X.output}}` variables a prompt
 * reads), deliver — one inbox item per member for a notification, one
 * bounded HTTP call for a webhook — and record the result as the node's
 * output, so the nodes after it can read what it did. A notification commits
 * with its recording. A webhook is called after the commit, because nothing
 * else can write while a transaction is open; `callWebhookNode` records the
 * answer and continues the run.
 */
async function startOutputNode(
  tx: Tx,
  ctx: NodeContext & { config: WorkflowOutputConfig }
): Promise<void> {
  const { run, node, row, rows, config } = ctx;
  const render = (template: string) => renderNodePrompt(run.graph, template, rows);

  const title = config.type === "notification" ? render(config.title) : null;
  const body = render(config.body);
  const reads = [...new Set([...(title?.reads ?? []), ...body.reads])];
  const missing = [...new Set([...(title?.missing ?? []), ...body.missing])];
  const input =
    config.type === "notification"
      ? [title?.prompt ?? "", body.prompt].filter(Boolean).join("\n\n")
      : body.prompt;

  const now = new Date();
  await tx
    .update(workflowRunNodes)
    .set({ status: "running", input: input || null, startedAt: now })
    .where(
      and(
        eq(workflowRunNodes.workflowRunId, run.id),
        eq(workflowRunNodes.nodeId, node.id)
      )
    );
  row.status = "running";
  row.input = input || null;
  row.startedAt = now;
  await logLine(
    tx,
    run.id,
    node.id,
    "info",
    `${node.name} started · ${describeWorkflowOutput(config)}` + readsNote(reads, missing)
  );

  if (config.type === "webhook") {
    const key = nodeKey(run.id, node.id);
    // From here on, so the sweeper leaves the node alone.
    webhookCalls.add(key);
    afterCommit(tx, () => void callWebhookNode(run.id, node.id, config, body.prompt), key);
    return;
  }
  let result: { output: string; note: string };
  try {
    result = await deliverNotification(tx, ctx, title?.prompt ?? "", body.prompt);
  } catch (err) {
    await failNode(tx, run.id, row, deliveryReason(err));
    return;
  }
  await completeNode(tx, run.id, row, result.output, result.note);
}

const nodeKey = (workflowRunId: string, nodeId: string) => `${workflowRunId}\n${nodeId}`;
/** The webhook nodes whose call is out. One that runs without being here was cut off by a stop. */
const webhookCalls = new Set<string>();

/** Call a webhook node's URL, record the answer and continue the run. Never throws. */
async function callWebhookNode(
  workflowRunId: string,
  nodeId: string,
  config: WorkflowOutputWebhookConfig,
  body: string
): Promise<void> {
  const key = nodeKey(workflowRunId, nodeId);
  try {
    const answer = await deliverWebhookCall(config, body).then(
      (result) => ({ ok: true as const, ...result }),
      (err: unknown) => ({ ok: false as const, reason: deliveryReason(err) })
    );
    await db().transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(workflowRunNodes)
        .where(and(eq(workflowRunNodes.workflowRunId, workflowRunId), eq(workflowRunNodes.nodeId, nodeId)));
      // Cancelled while the call was out: that stands.
      if (row?.status !== "running") return;
      if (answer.ok) await completeNode(tx, workflowRunId, row, answer.output, answer.note);
      else await failNode(tx, workflowRunId, row, answer.reason);
      await advanceWorkflowRun(tx, workflowRunId);
    });
  } catch (err) {
    // The sweeper closes the node.
    console.error(`[workflows] Recording the webhook call of ${workflowRunId} failed:`, err);
  } finally {
    webhookCalls.delete(key);
  }
}

/**
 * Write the notification to every member's inbox and say how many it
 * reached. The node's output is what later nodes read in
 * `{{this node.output}}`.
 */
async function deliverNotification(
  tx: Tx,
  ctx: NodeContext,
  title: string,
  body: string
): Promise<{ output: string; note: string }> {
  const recipients = await deliverWorkflowNotification(tx, {
    workspaceId: ctx.workflow.workspaceId,
    runId: ctx.run.id,
    nodeId: ctx.node.id,
    title,
    body,
    sender: ctx.workflow.name,
  });
  return {
    output: JSON.stringify({ type: "notification", title, recipients }, null, 2),
    note: recipients === 1 ? "notified 1 member" : `notified ${recipients} members`,
  };
}

/**
 * Fill in a prompt's `{{X.output}}` variables from the run's node rows, and
 * `{{X.output.some.path}}` ones with the value the path picks out. Names
 * resolve through the run's graph snapshot, the graph the validator checked;
 * a name that resolves to no single agent node (only possible in a graph
 * stored before variables were validated) stays as written. `missing` lists
 * the variables whose path found nothing (they filled in as nothing).
 */
export function renderNodePrompt(
  graph: WorkflowGraph,
  template: string,
  rows: Pick<WorkflowRunNodeRow, "nodeId" | "output">[]
): { prompt: string; reads: string[]; missing: string[] } {
  if (!findWorkflowVariables(template).some((v) => v.field === WORKFLOW_OUTPUT_FIELD)) {
    return { prompt: template, reads: [], missing: [] };
  }
  const byName = new Map<string, WorkflowNode[]>();
  for (const node of graph.nodes) {
    const key = workflowNameKey(node.name);
    byName.set(key, [...(byName.get(key) ?? []), node]);
  }
  const reads = new Set<string>();
  const missing = new Set<string>();
  const prompt = renderWorkflowPrompt(
    template,
    (key) => {
      const matches = byName.get(key);
      if (matches?.length !== 1 || matches[0].config.kind === "manual") return undefined;
      reads.add(matches[0].name);
      return rows.find((row) => row.nodeId === matches[0].id)?.output ?? "";
    },
    (variable) => missing.add(variable.text)
  );
  return { prompt, reads: [...reads], missing: [...missing] };
}

/** The end of a node's start log line: what it read, and the paths that found nothing. */
function readsNote(reads: string[], missing: string[]): string {
  return (
    (reads.length ? ` · reads ${reads.join(", ")}` : "") +
    (missing.length ? ` · nothing at ${missing.join(", ")}` : "")
  );
}

/** Mark a node failed and log why. */
async function failNode(
  tx: Tx,
  workflowRunId: string,
  row: WorkflowRunNodeRow,
  message: string
): Promise<void> {
  const error = cleanReason(message) ?? "The node failed.";
  const now = new Date();
  await tx
    .update(workflowRunNodes)
    .set({ status: "failed", error, finishedAt: now })
    .where(
      and(
        eq(workflowRunNodes.workflowRunId, workflowRunId),
        eq(workflowRunNodes.nodeId, row.nodeId)
      )
    );
  row.status = "failed";
  row.error = error;
  row.finishedAt = now;
  await logLine(tx, workflowRunId, row.nodeId, "error", `${row.name} failed: ${error}`);
}

/** Mark a node completed with its output and log the line. */
async function completeNode(
  tx: Tx,
  workflowRunId: string,
  row: WorkflowRunNodeRow,
  output: string,
  note?: string
): Promise<void> {
  const now = new Date();
  await tx
    .update(workflowRunNodes)
    .set({ status: "completed", output, finishedAt: now })
    .where(
      and(
        eq(workflowRunNodes.workflowRunId, workflowRunId),
        eq(workflowRunNodes.nodeId, row.nodeId)
      )
    );
  row.status = "completed";
  row.output = output;
  row.finishedAt = now;
  await logLine(
    tx,
    workflowRunId,
    row.nodeId,
    "info",
    `${row.name} completed${note ? ` · ${note}` : ""}`
  );
}

/**
 * One bounded HTTP call. A non-2xx answer fails the node, like a failed
 * agent run; a 2xx answer's status and a capped excerpt of its body become
 * the node's output.
 */
async function deliverWebhookCall(
  config: WorkflowOutputWebhookConfig,
  body: string
): Promise<{ output: string; note: string }> {
  const { status, text } = await callOutputWebhook(config, body);
  if (status < 200 || status > 299) {
    const excerpt = text.trim().slice(0, 120);
    throw new Error(`HTTP ${status}${excerpt ? ` · ${excerpt}` : ""}`);
  }
  return {
    output: JSON.stringify({ type: "webhook", status, body: text }, null, 2),
    note: `HTTP ${status}`,
  };
}

/**
 * The call itself: the API key as a Bearer token, the rendered body with a
 * JSON or plain-text content type, and a hard timeout. Returns the answer's
 * status and at most `MAX_WEBHOOK_RESPONSE_CHARS` characters of its body.
 */
async function callOutputWebhook(
  config: WorkflowOutputWebhookConfig,
  body: string
): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { "user-agent": "ApexBuild-Workflow" };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  if (body) {
    headers["content-type"] = looksLikeJson(body)
      ? "application/json"
      : "text/plain; charset=utf-8";
  }
  const response = await fetch(config.url, {
    method: config.method,
    headers,
    ...(body ? { body } : {}),
    redirect: "follow",
    signal: AbortSignal.timeout(WEBHOOK_OUTPUT_TIMEOUT_MS),
  });
  return { status: response.status, text: await readBoundedResponse(response) };
}

/** Whether a rendered body reads as JSON, for the request's content type. */
function looksLikeJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/** At most `MAX_WEBHOOK_RESPONSE_CHARS` of a response's body, cut mid-stream. */
async function readBoundedResponse(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length >= MAX_WEBHOOK_RESPONSE_CHARS) {
      await reader.cancel().catch(() => {});
      return text.slice(0, MAX_WEBHOOK_RESPONSE_CHARS);
    }
  }
  return (text + decoder.decode()).slice(0, MAX_WEBHOOK_RESPONSE_CHARS);
}

/** A one-line reason for a failed delivery, from the call's error shape. */
function deliveryReason(err: unknown): string {
  if (!(err instanceof Error)) return "The delivery failed.";
  if (err.name === "TimeoutError" || err.name === "AbortError") {
    return `The URL didn't answer within ${WEBHOOK_OUTPUT_TIMEOUT_MS / 1_000} seconds.`;
  }
  // undici wraps network failures in a TypeError with the code as `cause`.
  const cause = (err as { cause?: { code?: unknown } }).cause;
  if (typeof cause?.code === "string" && cause.code) {
    return `The call failed (${cause.code}).`;
  }
  return err.message || "The delivery failed.";
}

/** Close a workflow run and write its final log line. */
async function finishWorkflowRun(
  tx: Tx,
  run: WorkflowRunRow,
  status: "completed" | "failed",
  error: string | null
): Promise<void> {
  await tx
    .update(workflowRuns)
    .set({ status, error, finishedAt: new Date() })
    .where(eq(workflowRuns.id, run.id));
  await logLine(
    tx,
    run.id,
    null,
    status === "failed" ? "error" : "info",
    status === "failed" ? `Workflow failed: ${error}` : "Workflow completed"
  );
}

/** The last assistant message's latest version, or `null`. */
async function readReply(tx: Tx, sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null;
  try {
    const history = await loadMessages(tx, sessionId);
    const last = history.findLast((message) => message.role === "assistant");
    if (!last) return null;
    return last.versions.at(-1) ?? "";
  } catch {
    // The session was deleted with its messages; the output is simply gone.
    return null;
  }
}

/**
 * The completion hook of an agent node's run, called by `finishRun` in its
 * own transaction. Finds the node by run id, records the outcome (with the
 * reply as the node's output), then advances the workflow: the run's result
 * and the nodes it starts commit together.
 */
export async function onAgentRunFinished(
  tx: Tx,
  run: Pick<RunRow, "id" | "sessionId" | "trigger">,
  status: "completed" | "cancelled" | "failed",
  error?: string
): Promise<void> {
  if (run.trigger !== "workflow") return;
  const [found] = await tx
    .select({ workflowRunId: workflowRunNodes.workflowRunId, nodeId: workflowRunNodes.nodeId })
    .from(workflowRunNodes)
    .where(eq(workflowRunNodes.runId, run.id));
  if (!found) return;

  // Lock the node first, then the workflow run row (the order `advance` runs in).
  const [node] = await tx
    .select()
    .from(workflowRunNodes)
    .where(
      and(
        eq(workflowRunNodes.workflowRunId, found.workflowRunId),
        eq(workflowRunNodes.nodeId, found.nodeId)
      )
    );
  // Already terminal: a cancel got here first, and its state stands.
  if (!node || node.status !== "running") return;

  const reason =
    status === "completed"
      ? null
      : cleanReason(error) ?? (status === "failed" ? "The agent run failed." : null);
  const output = status === "completed" ? await readReply(tx, run.sessionId) : null;
  await tx
    .update(workflowRunNodes)
    .set({ status, error: reason, output, finishedAt: new Date() })
    .where(
      and(
        eq(workflowRunNodes.workflowRunId, node.workflowRunId),
        eq(workflowRunNodes.nodeId, node.nodeId)
      )
    );
  await logLine(
    tx,
    node.workflowRunId,
    node.nodeId,
    status === "failed" ? "error" : "info",
    status === "completed"
      ? `${node.name} completed`
      : status === "failed"
        ? `${node.name} failed: ${reason}`
        : `${node.name} cancelled`
  );
  await advanceWorkflowRun(tx, node.workflowRunId);
}

/**
 * Cancel a running workflow. Workflow state is committed first; the agent
 * runs behind its nodes are cancelled afterwards, each in its own
 * transaction, because a cancel locks the run row and run rows are never
 * locked together with workflow rows (see the lock order above). A run that
 * finishes first is left as it is: its hook sees the node already cancelled.
 */
export async function cancelWorkflowRun(
  workflowId: string,
  runId: string,
  workspaceId: string
): Promise<WorkflowRunSummary> {
  if (!isUuid(workflowId)) throw new WorkflowError("Run not found", 404);
  const childRuns = await db().transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(workflowRuns)
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.workflowId, workflowId)));
    if (!run) throw new WorkflowError("Run not found", 404);
    const [workflow] = await tx
      .select({ id: workflows.id })
      .from(workflows)
      .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, workspaceId)));
    if (!workflow) throw new WorkflowError("Run not found", 404);
    if (run.status !== "running") return [];

    const now = new Date();
    await tx
      .update(workflowRuns)
      .set({ status: "cancelled", finishedAt: now })
      .where(eq(workflowRuns.id, runId));
    await tx
      .update(workflowRunNodes)
      .set({ status: "cancelled", finishedAt: now })
      .where(
        and(
          eq(workflowRunNodes.workflowRunId, runId),
          eq(workflowRunNodes.status, "pending")
        )
      );
    // A running node is being finished by its own hook, which holds the node
    // row and waits for this workflow run row: skip locked nodes instead of
    // waiting (the hook then records the real outcome).
    const running = await tx
      .select()
      .from(workflowRunNodes)
      .where(
        and(eq(workflowRunNodes.workflowRunId, runId), eq(workflowRunNodes.status, "running"))
      );
    const ids: string[] = [];
    for (const node of running) {
      await tx
        .update(workflowRunNodes)
        .set({ status: "cancelled", finishedAt: now })
        .where(
          and(
            eq(workflowRunNodes.workflowRunId, node.workflowRunId),
            eq(workflowRunNodes.nodeId, node.nodeId)
          )
        );
      if (node.runId) ids.push(node.runId);
    }
    await logLine(tx, runId, null, "info", "Run cancelled");
    return ids;
  });

  for (const id of childRuns) {
    await cancelRun(id, workspaceId).catch((err) => {
      // The run may have finished first; its hook then found the node cancelled.
      console.error(`[workflows] Cancelling agent run ${id} failed:`, err);
    });
  }
  return getWorkflowRunSummary(workflowId, runId, workspaceId);
}

/** One run's summary, or a 404 when it isn't this workflow's. */
async function getWorkflowRunSummary(
  workflowId: string,
  runId: string,
  workspaceId: string
): Promise<WorkflowRunSummary> {
  const [row] = await db()
    .select({ run: workflowRuns })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(
      and(
        eq(workflowRuns.id, runId),
        eq(workflowRuns.workflowId, workflowId),
        eq(workflows.workspaceId, workspaceId)
      )
    );
  if (!row) throw new WorkflowError("Run not found", 404);
  return toWorkflowRunSummary(row.run);
}

/** The workflow's runs, newest first. */
export async function getWorkflowRuns(
  workflowId: string,
  workspaceId: string,
  limit = 50
): Promise<WorkflowRunSummary[]> {
  await assertWorkflow(workflowId, workspaceId);
  const rows = await db()
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.workflowId, workflowId))
    .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
    .limit(Math.min(Math.max(Math.floor(limit), 1), 200));
  return rows.map(toWorkflowRunSummary);
}

/**
 * One run with its nodes in graph order and a page of logs. `afterLog` returns
 * only newer lines (the run screen resumes from the last id it saw); without
 * it the last 500 lines are returned, oldest first.
 */
export async function getWorkflowRun(
  workflowId: string,
  runId: string,
  workspaceId: string,
  afterLog?: number
): Promise<WorkflowRunDetail> {
  await assertWorkflow(workflowId, workspaceId);
  const [run] = await db()
    .select()
    .from(workflowRuns)
    .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.workflowId, workflowId)));
  if (!run) throw new WorkflowError("Run not found", 404);

  const nodeRows = await db()
    .select()
    .from(workflowRunNodes)
    .where(eq(workflowRunNodes.workflowRunId, runId));
  const byId = new Map(nodeRows.map((row) => [row.nodeId, row]));
  const nodes = run.graph.nodes.flatMap((node) => {
    const row = byId.get(node.id);
    return row ? [toWorkflowNodeRun(row)] : [];
  });

  const logs =
    afterLog !== undefined
      ? await db()
          .select()
          .from(workflowRunLogs)
          .where(
            and(eq(workflowRunLogs.workflowRunId, runId), gt(workflowRunLogs.id, afterLog))
          )
          .orderBy(asc(workflowRunLogs.id))
          .limit(MAX_LOG_PAGE)
      : (
          await db()
            .select()
            .from(workflowRunLogs)
            .where(eq(workflowRunLogs.workflowRunId, runId))
            .orderBy(desc(workflowRunLogs.id))
            .limit(MAX_LOG_PAGE)
        ).reverse();

  return {
    run: toWorkflowRunSummary(run),
    graph: run.graph,
    nodes,
    logs: logs.map(toLogEntry),
  };
}

/** 404 unless the workflow exists in the workspace. */
async function assertWorkflow(workflowId: string, workspaceId: string): Promise<void> {
  if (!isUuid(workflowId)) throw new WorkflowError("Workflow not found", 404);
  const [workflow] = await db()
    .select({ id: workflows.id })
    .from(workflows)
    .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, workspaceId)));
  if (!workflow) throw new WorkflowError("Workflow not found", 404);
}

/** Cancel every running run of a workflow (used when the workflow is deleted). */
export async function cancelActiveWorkflowRuns(
  workflowId: string,
  workspaceId: string
): Promise<void> {
  if (!isUuid(workflowId)) return;
  const rows = await db()
    .select({ id: workflowRuns.id })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(
      and(
        eq(workflowRuns.workflowId, workflowId),
        eq(workflowRuns.status, "running"),
        eq(workflows.workspaceId, workspaceId)
      )
    );
  for (const { id } of rows) {
    await cancelWorkflowRun(workflowId, id, workspaceId).catch((err) => {
      console.error(`[workflows] Cancelling run ${id} before delete failed:`, err);
    });
  }
}

/**
 * Reconcile running workflow runs, every second.
 * A finish hook commits the node and the advance atomically, so this only
 * catches what a lost commit (a crash between writes, a dropped response)
 * could leave behind: a node still marked running whose agent run has ended,
 * or a run whose nodes are all terminal but which was never closed. Each run
 * is handled in its own transaction, and every step is idempotent.
 */
export async function sweepWorkflowRuns(): Promise<void> {
  const active = await db()
    .select({ id: workflowRuns.id })
    .from(workflowRuns)
    .where(eq(workflowRuns.status, "running"))
    .limit(SWEEP_LIMIT);
  for (const { id } of active) {
    try {
      await db().transaction((tx) => reconcileWorkflowRun(tx, id));
    } catch (err) {
      console.error(`[workflows] Reconciling run ${id} failed:`, err);
    }
  }
}

async function reconcileWorkflowRun(tx: Tx, workflowRunId: string): Promise<void> {
  // Skip a run another transaction is advancing; the next tick sees it again.
  const [run] = await tx
    .select()
    .from(workflowRuns)
    .where(and(eq(workflowRuns.id, workflowRunId), eq(workflowRuns.status, "running")));
  if (!run) return;

  const rows = await tx
    .select()
    .from(workflowRunNodes)
    .where(eq(workflowRunNodes.workflowRunId, workflowRunId));
  for (const row of rows) {
    if (row.status !== "running") continue;
    // Same node-then-workflow lock order as the finish hook; skip a node being
    // finished right now instead of waiting on it while holding this run.
    const [node] = await tx
      .select()
      .from(workflowRunNodes)
      .where(
        and(
          eq(workflowRunNodes.workflowRunId, workflowRunId),
          eq(workflowRunNodes.nodeId, row.nodeId)
        )
      );
    if (!node || node.status !== "running") continue;

    if (webhookCalls.has(nodeKey(workflowRunId, node.nodeId))) continue;
    if (!node.runId) {
      await markSweptNode(
        tx,
        node,
        "failed",
        node.kind === "output"
          ? "The server stopped while the call was out; it may have arrived."
          : "The agent run behind this node is missing.",
        null
      );
      continue;
    }
    const [child] = await tx
      .select({ status: runs.status, error: runs.error })
      .from(runs)
      .where(eq(runs.id, node.runId));
    if (!child) {
      await markSweptNode(
        tx,
        node,
        "failed",
        "The agent run behind this node disappeared.",
        null
      );
      continue;
    }
    if (
      child.status !== "completed" &&
      child.status !== "cancelled" &&
      child.status !== "failed"
    ) {
      continue; // Still queued/running: its own hook will report.
    }
    const status = nodeStatusForRun(child.status);
    await markSweptNode(
      tx,
      node,
      status,
      status === "failed" ? cleanReason(child.error) ?? "The agent run failed." : null,
      status === "completed" ? await readReply(tx, node.sessionId) : null
    );
  }

  await advanceWorkflowRun(tx, workflowRunId);
}

/** Apply a run's final status to a node the sweeper holds. */
async function markSweptNode(
  tx: Tx,
  node: WorkflowRunNodeRow,
  status: "completed" | "failed" | "cancelled",
  error: string | null,
  output: string | null
): Promise<void> {
  await tx
    .update(workflowRunNodes)
    .set({ status, error, output, finishedAt: new Date() })
    .where(
      and(
        eq(workflowRunNodes.workflowRunId, node.workflowRunId),
        eq(workflowRunNodes.nodeId, node.nodeId)
      )
    );
  await logLine(
    tx,
    node.workflowRunId,
    node.nodeId,
    status === "failed" ? "error" : "info",
    status === "completed"
      ? `${node.name} completed`
      : status === "failed"
        ? `${node.name} failed: ${error}`
        : `${node.name} cancelled`
  );
}

const nodeStatusForRun = (status: RunStatus): "completed" | "failed" | "cancelled" =>
  status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed";
