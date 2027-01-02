// Workflows store (tables in `./db/schema.ts`).
//
// A workflow is a validated node graph (see `@apex/protocol/workflows`). The
// graph is checked on every write with `parseWorkflowGraph`, the single
// validator, and every agent node must name an agent of the workflow's
// executor: the member it runs as, with their model secrets. The creator is the executor; an admin can take a
// workflow over or ask another member to take it over (`handoverTo`), but the
// target must accept themselves — nobody makes another member's agents and
// model secrets run.
// Writing a graph also rewrites the trigger columns (kind, next scheduled run
// and the webhook secret's lifespan); the secret itself is created and
// rotated by `workflow-triggers.ts`. Execution lives in `./workflow-runs.ts`;
// this module only stores definitions and reads the last run for the list and
// editor screens.
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import {
  describeWorkflowTrigger,
  emptyWorkflowGraph,
  MAX_WORKFLOW_DESCRIPTION_CHARS,
  MAX_WORKFLOW_NAME_CHARS,
  nextScheduledRunAt,
  parseWorkflowGraph,
  type WorkflowDetail,
  type WorkflowExecutor,
  type WorkflowGraph,
  type WorkflowHandover,
  type WorkflowRunSummary,
  type WorkflowSummary,
  type WorkflowTriggerConfig,
  type WorkflowTriggerKind,
  type WorkflowTriggerSummary,
  workflowWebhookPath,
} from "@apex/protocol/workflows";

import { db, isUuid, type Tx } from "./db/index.ts";
import { agents, users, workspaceMembers, type WorkflowRow, workflowRuns, workflows } from "./db/schema.ts";
import {
  cancelActiveWorkflowRuns,
  toWorkflowRunSummary,
  WorkflowError,
} from "./workflow-runs.ts";
import { triggerConfigOf } from "./workflow-triggers.ts";

// One error class for the store and the engine, so every workflow route maps
// the same `WorkflowError` to its HTTP status.
export { WorkflowError };

const toSummary = (
  row: WorkflowRow,
  lastRun: WorkflowRunSummary | null,
  executors: Map<string, WorkflowExecutor>
): WorkflowSummary => ({
  id: row.id,
  name: row.name,
  description: row.description,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  active: row.active,
  trigger: toTriggerSummary(row),
  lastRun,
  executor: (row.executorId && executors.get(row.executorId)) || null,
  handover: toHandover(row, executors),
});

/** The pending handover a row has, or null; needs its target in `executors`. */
function toHandover(
  row: WorkflowRow,
  executors: Map<string, WorkflowExecutor>
): WorkflowHandover | null {
  if (!row.handoverToId) return null;
  const to = executors.get(row.handoverToId);
  if (!to) return null;
  return {
    to,
    requestedAt: (row.handoverRequestedAt ?? row.updatedAt).toISOString(),
  };
}

/** The account ids a workflow's summary needs: its executor and handover target. */
const executorIdsOf = (row: WorkflowRow) => [row.executorId, row.handoverToId];

/** The accounts `ids` name, as a workflow shows its executor. */
async function executorsOf(ids: (string | null)[], tx?: Tx): Promise<Map<string, WorkflowExecutor>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Map();
  const rows = await (tx ?? db())
    .select({ id: users.id, name: users.name, email: users.email, avatarUrl: users.avatarUrl })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

/** What starts the workflow, without ever exposing the webhook secret. */
const toTriggerSummary = (row: WorkflowRow): WorkflowTriggerSummary => {
  const config = triggerConfigOf(row.graph);
  return {
    kind: row.triggerKind,
    description: config ? describeWorkflowTrigger(config) : "Unknown trigger",
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    webhook: {
      configured: row.webhookSecretHash !== null,
      hint: row.webhookSecretHint,
      createdAt: row.webhookSecretCreatedAt?.toISOString() ?? null,
      path: workflowWebhookPath(row.id),
    },
  };
};

/** The trigger columns a saved graph implies, carried over when it didn't change. */
type TriggerState = {
  triggerKind: WorkflowTriggerKind;
  nextRunAt: Date | null;
  webhookSecretHash: string | null;
  webhookSecretHint: string | null;
  webhookSecretCreatedAt: Date | null;
};

/**
 * A trigger config as text, to tell whether it changed. What a schedule does
 * about a run that is still going is left out: it doesn't move the next run.
 */
const triggerKey = (config: WorkflowTriggerConfig) =>
  JSON.stringify(config.kind === "schedule" ? { ...config, overlap: undefined } : config);

/**
 * The trigger columns for a graph being written. A schedule keeps its pending
 * `nextRunAt` (and a webhook its secret) while the trigger config is unchanged,
 * so editing the name or an agent doesn't delay the next run or break the link.
 * Anything else starts fresh: a new webhook needs a new link, and a new or
 * changed schedule counts from now.
 */
function triggerStateFor(
  graph: WorkflowGraph,
  previous: WorkflowRow | null,
  now = new Date()
): TriggerState {
  const config = triggerConfigOf(graph);
  const previousConfig = previous ? triggerConfigOf(previous.graph) : null;
  const unchanged =
    config !== null &&
    previousConfig !== null &&
    triggerKey(config) === triggerKey(previousConfig);
  const kind = config?.kind ?? "manual";
  const nextRunAt =
    config?.kind === "schedule"
      ? unchanged && previous?.nextRunAt
        ? previous.nextRunAt
        : nextScheduledRunAt(config, now)
      : null;
  const keepWebhook = kind === "webhook" && unchanged && previous;
  return {
    triggerKind: kind,
    nextRunAt,
    webhookSecretHash: keepWebhook ? previous.webhookSecretHash : null,
    webhookSecretHint: keepWebhook ? previous.webhookSecretHint : null,
    webhookSecretCreatedAt: keepWebhook ? previous.webhookSecretCreatedAt : null,
  };
}

const toDetail = (
  row: WorkflowRow,
  lastRun: WorkflowRunSummary | null,
  executors: Map<string, WorkflowExecutor>
): WorkflowDetail => ({
  ...toSummary(row, lastRun, executors),
  graph: row.graph,
});

/** The latest run of every workflow named, in one query. */
async function lastRuns(workflowIds: string[]): Promise<Map<string, WorkflowRunSummary>> {
  if (!workflowIds.length) return new Map();
  const rows = await db()
    .select()
    .from(workflowRuns)
    .where(
      and(
        inArray(workflowRuns.workflowId, workflowIds),
        sql`${workflowRuns.id} = (
          select latest.id from ${workflowRuns} latest
          where latest.workflow_id = ${workflowRuns.workflowId}
          order by latest.created_at desc, latest.id desc limit 1
        )`
      )
    );
  return new Map(rows.map((row) => [row.workflowId, toWorkflowRunSummary(row)]));
}

/** The workspace's workflows with their last run, most recently edited first. */
export async function listWorkflows(workspaceId: string): Promise<WorkflowSummary[]> {
  const rows = await db()
    .select()
    .from(workflows)
    .where(eq(workflows.workspaceId, workspaceId))
    .orderBy(desc(workflows.updatedAt));
  const [latest, executors] = await Promise.all([
    lastRuns(rows.map((row) => row.id)),
    executorsOf(rows.flatMap(executorIdsOf)),
  ]);
  return rows.map((row) => toSummary(row, latest.get(row.id) ?? null, executors));
}

/** One workflow with its graph. `null` if it doesn't exist in the workspace. */
export async function getWorkflow(
  id: string,
  workspaceId: string
): Promise<WorkflowDetail | null> {
  if (!isUuid(id)) return null;
  const [row] = await db()
    .select()
    .from(workflows)
    .where(and(eq(workflows.id, id), eq(workflows.workspaceId, workspaceId)));
  if (!row) return null;
  return toDetail(
    row,
    (await lastRuns([row.id])).get(row.id) ?? null,
    await executorsOf(executorIdsOf(row))
  );
}

/**
 * Create a workflow from a `CreateWorkflowRequest`, with `userId` (its
 * creator) as its executor. Without a graph it starts as one manual trigger.
 * Throws `WorkflowError` on bad input.
 */
export async function createWorkflow(
  body: unknown,
  workspaceId: string,
  userId: string
): Promise<WorkflowDetail> {
  const input = asObject(body);
  if (input.name === undefined) throw new WorkflowError("`name` is required.", 400);
  const name = normalizeName(input.name);
  const description =
    input.description === undefined ? "" : normalizeDescription(input.description);
  const graph = input.graph === undefined ? emptyWorkflowGraph() : normalizeGraph(input.graph);

  return db().transaction(async (tx) => {
    await assertGraphRefs(tx, graph, workspaceId, userId);
    const [row] = await tx
      .insert(workflows)
      .values({
        workspaceId,
        name,
        description,
        graph,
        executorId: userId,
        ...triggerStateFor(graph, null),
      })
      .returning();
    return toDetail(row, null, await executorsOf(executorIdsOf(row), tx));
  });
}

/**
 * Apply an `UpdateWorkflowRequest` (only the fields to change) for `userId`.
 * Admins (`canManage`) may change any field; a member the workflow was handed
 * to may accept it (`executorId` = their own id, with their graph) or decline
 * it (`handoverTo: null`). `null` if there is no such workflow. Throws
 * `WorkflowError` on bad input or missing permission.
 */
export async function updateWorkflow(
  id: string,
  body: unknown,
  workspaceId: string,
  userId: string,
  canManage: boolean
): Promise<WorkflowDetail | null> {
  if (!isUuid(id)) return null;
  const input = asObject(body);

  if (!canManage) {
    const wantsDecline = input.handoverTo === null;
    const wantsAccept = input.executorId !== undefined;
    if (!wantsAccept && !wantsDecline) {
      throw new WorkflowError("Only workspace admins can change a workflow.", 403);
    }
    if (wantsAccept && input.handoverTo !== undefined) {
      throw new WorkflowError("Send either `executorId` or `handoverTo`, not both.", 400);
    }
    if (input.active !== undefined || (input.handoverTo !== undefined && !wantsDecline)) {
      throw new WorkflowError("Only workspace admins can change a workflow.", 403);
    }
    if (
      wantsDecline &&
      (input.name !== undefined ||
        input.description !== undefined ||
        input.graph !== undefined ||
        input.executorId !== undefined)
    ) {
      throw new WorkflowError("Only workspace admins can change a workflow.", 403);
    }
    if (wantsAccept && input.executorId !== userId) {
      throw new WorkflowError(
        "`executorId` can only be your own id: you take the workflow over, so it runs as you.",
        403
      );
    }
  }
  if (input.executorId !== undefined && input.handoverTo !== undefined) {
    throw new WorkflowError("Send either `executorId` or `handoverTo`, not both.", 400);
  }

  const patch: Partial<
    Pick<
      WorkflowRow,
      | "name"
      | "description"
      | "graph"
      | "active"
      | "executorId"
      | "handoverToId"
      | "handoverRequestedAt"
      | "triggerKind"
      | "nextRunAt"
      | "webhookSecretHash"
      | "webhookSecretHint"
      | "webhookSecretCreatedAt"
    >
  > = {};
  if (input.name !== undefined) patch.name = normalizeName(input.name);
  if (input.description !== undefined) {
    patch.description = normalizeDescription(input.description);
  }
  if (input.graph !== undefined) patch.graph = normalizeGraph(input.graph);
  if (input.active !== undefined) patch.active = normalizeActive(input.active);
  if (input.executorId !== undefined) {
    // Taking a workflow over only: nobody makes another member's agents and
    // model secrets run.
    if (typeof input.executorId !== "string" || input.executorId !== userId) {
      throw new WorkflowError(
        "`executorId` can only be your own id: you take the workflow over, so it runs as you.",
        403
      );
    }
    patch.executorId = userId;
  }
  const handoverTo =
    input.handoverTo === undefined ? undefined : normalizeHandoverTarget(input.handoverTo);
  if (!Object.keys(patch).length && handoverTo === undefined) {
    throw new WorkflowError(
      "Provide `name`, `description`, `graph`, `active`, `executorId` or `handoverTo`.",
      400
    );
  }

  return db().transaction(async (tx) => {
    const [previous] = await tx
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, id), eq(workflows.workspaceId, workspaceId)));
    if (!previous) return null;

    // A non-admin may only act on a handover the row actually addresses to
    // them.
    if (!canManage && previous.handoverToId !== userId) {
      throw new WorkflowError("This workflow hasn't been handed to you.", 403);
    }

    if (handoverTo !== undefined) {
      if (handoverTo === null) {
        patch.handoverToId = null;
        patch.handoverRequestedAt = null;
      } else {
        if (handoverTo === previous.executorId) {
          throw new WorkflowError("That member already runs this workflow.", 400);
        }
        if (handoverTo === userId) {
          throw new WorkflowError(
            "To take the workflow over yourself, send `executorId` instead.",
            400
          );
        }
        const [member] = await tx
          .select({ userId: workspaceMembers.userId })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, workspaceId),
              eq(workspaceMembers.userId, handoverTo)
            )
          );
        if (!member) {
          throw new WorkflowError("That account isn't a member of this workspace.", 400);
        }
        patch.handoverToId = handoverTo;
        patch.handoverRequestedAt = new Date();
      }
    }

    // Becoming the executor (taking over or accepting) ends any pending handover.
    if (patch.executorId !== undefined) {
      patch.handoverToId = null;
      patch.handoverRequestedAt = null;
    }

    const executorId = patch.executorId ?? previous.executorId;
    // A new graph, or the same graph under a new executor, must name the
    // executor's agents.
    if (patch.graph || (patch.executorId && patch.executorId !== previous.executorId)) {
      await assertGraphRefs(tx, patch.graph ?? previous.graph, workspaceId, executorId);
    }
    if (patch.graph) {
      Object.assign(patch, triggerStateFor(patch.graph, previous));
    }
    // Saving a graph never schedules anything while the workflow is off.
    if (patch.graph && !previous.active) {
      patch.nextRunAt = null;
    }
    // The toggle owns the schedule: pausing clears the due instant, resuming
    // counts the interval from then. The webhook secret is untouched either
    // way, so the link keeps working when the workflow is turned back on.
    if (patch.active !== undefined && patch.active !== previous.active) {
      if (!patch.active) {
        patch.nextRunAt = null;
      } else {
        const config = triggerConfigOf(patch.graph ?? previous.graph);
        if (config?.kind === "schedule") {
          patch.nextRunAt = nextScheduledRunAt(config, new Date());
        }
      }
    }
    const [row] = await tx
      .update(workflows)
      .set({ ...patch, updatedAt: sql`now()` })
      .where(and(eq(workflows.id, id), eq(workflows.workspaceId, workspaceId)))
      .returning();
    if (!row) return null;
    return toDetail(
      row,
      (await lastRuns([row.id])).get(row.id) ?? null,
      await executorsOf(executorIdsOf(row), tx)
    );
  });
}

/**
 * Delete a workflow. Its active runs are cancelled first, each in its own
 * transaction (see `cancelWorkflowRun`); deleting the row then cascades its
 * runs, nodes and logs. Returns `false` if there was no such workflow.
 */
export async function deleteWorkflow(id: string, workspaceId: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  await cancelActiveWorkflowRuns(id, workspaceId);
  const deleted = await db()
    .delete(workflows)
    .where(and(eq(workflows.id, id), eq(workflows.workspaceId, workspaceId)))
    .returning({ id: workflows.id });
  return deleted.length > 0;
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new WorkflowError("Invalid JSON body", 400);
  }
  return body as Record<string, unknown>;
}

/** A workflow name: one line, 1..`MAX_WORKFLOW_NAME_CHARS`. */
function normalizeName(value: unknown): string {
  if (typeof value !== "string") {
    throw new WorkflowError("`name` must be a string.", 400);
  }
  const name = value.replaceAll("\u0000", "").replace(/\s+/g, " ").trim();
  if (!name) throw new WorkflowError("`name` can't be empty.", 400);
  if (name.length > MAX_WORKFLOW_NAME_CHARS) {
    throw new WorkflowError(
      `\`name\` is too long (at most ${MAX_WORKFLOW_NAME_CHARS} characters).`,
      400
    );
  }
  return name;
}

/** A description: trimmed, at most `MAX_WORKFLOW_DESCRIPTION_CHARS`. */
function normalizeDescription(value: unknown): string {
  if (typeof value !== "string") {
    throw new WorkflowError("`description` must be a string.", 400);
  }
  const description = value.replaceAll("\u0000", "").trim();
  if (description.length > MAX_WORKFLOW_DESCRIPTION_CHARS) {
    throw new WorkflowError(
      `\`description\` is too long (at most ${MAX_WORKFLOW_DESCRIPTION_CHARS} characters).`,
      400
    );
  }
  return description;
}

/** Validate a graph with the protocol's single validator. */
function normalizeGraph(value: unknown): WorkflowGraph {
  const parsed = parseWorkflowGraph(value);
  if (!parsed.ok) throw new WorkflowError(parsed.error, 400);
  return parsed.graph;
}

/** The workflow's on/off state: exactly a boolean. */
function normalizeActive(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new WorkflowError("`active` must be a boolean.", 400);
  }
  return value;
}

/** A handover target: a workspace member's user id, or null to cancel. */
function normalizeHandoverTarget(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !isUuid(value.trim())) {
    throw new WorkflowError(
      "`handoverTo` must be a workspace member's user id, or null to cancel a handover.",
      400
    );
  }
  return value.trim();
}

/**
 * What a graph names must exist for it: every agent node one of the
 * executor's agents (the workflow runs as them), and an `assigned` trigger's
 * member one of the workspace's.
 */
async function assertGraphRefs(
  tx: Tx,
  graph: WorkflowGraph,
  workspaceId: string,
  executorId: string | null
): Promise<void> {
  const ids = [
    ...new Set(
      graph.nodes.flatMap((node) =>
        node.config.kind === "agent" ? [node.config.agentId] : []
      )
    ),
  ];
  if (ids.length) {
    if (!executorId) {
      throw new WorkflowError(
        "This workflow has no executor, so its agent nodes have nobody to run as. Take it over first.",
        400
      );
    }
    const rows = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.userId, executorId), inArray(agents.id, ids)));
    const found = new Set(rows.map((row) => row.id));
    for (const node of graph.nodes) {
      if (node.config.kind !== "agent" || found.has(node.config.agentId)) continue;
      throw new WorkflowError(
        `Node "${node.name}" selects an agent that isn't one of the executor's. A workflow runs its executor's agents: pick one of theirs.`,
        400
      );
    }
  }
  for (const node of graph.nodes) {
    const config = node.config;
    if (config.kind !== "task_event" || config.on !== "assigned" || !config.toUserId) continue;
    const [member] = await tx
      .select({ userId: workspaceMembers.userId })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, config.toUserId)));
    if (!member) {
      throw new WorkflowError(`Node "${node.name}" filters on an assignee who isn't a member of this workspace.`, 400);
    }
  }
}
