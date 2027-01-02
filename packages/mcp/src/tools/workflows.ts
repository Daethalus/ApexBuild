// Workflow tools: read workflows and their runs, start and cancel runs, and —
// for workspace admins — create, edit, pause and delete workflows and manage
// their webhook link. The graph is validated by `@apex/protocol/workflows`
// before it is sent, so a malformed graph is a tool error, not a 400.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isTaskPriority, isTaskStatus } from "@apex/protocol/tasks";
import {
  DEFAULT_SCHEDULE_OVERLAP,
  emptyWorkflowGraph,
  isWorkflowTriggerKind,
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MAX_WORKFLOW_DESCRIPTION_CHARS,
  MAX_WORKFLOW_NAME_CHARS,
  MIN_SCHEDULE_INTERVAL_MINUTES,
  parseWorkflowGraph,
  WORKFLOW_SCHEDULE_OVERLAPS,
  WORKFLOW_SESSION_EVENTS,
  WORKFLOW_SESSION_RUN_OUTCOMES,
  WORKFLOW_TASK_EVENTS,
  WORKFLOW_TRIGGER_DEFAULT_NAMES,
  WORKFLOW_TRIGGER_KINDS,
  type WorkflowDetail,
  type WorkflowGraph,
  type WorkflowRunDetail,
  type WorkflowRunSummary,
  type WorkflowScheduleConfig,
  type WorkflowSessionEventKind,
  type WorkflowSessionRunOutcome,
  type WorkflowSummary,
  type WorkflowTaskEventKind,
  type WorkflowTriggerConfig,
  type WorkflowTriggerKind,
} from "@apex/protocol/workflows";
import { z } from "zod";

import { ApexInputError, type ApexClient } from "../client.ts";
import { TASK_PRIORITIES, TASK_STATUSES, type UpdateWorkflowRequest } from "../types.ts";
import {
  clip,
  ok,
  resolveLabels,
  resolveMember,
  resolveWorkflow,
  runTool,
  type ToolContext,
  when,
} from "./common.ts";

const WORKSPACE_ARG = "Workspace slug or id. Defaults to APEX_WORKSPACE, or your only workspace.";

const WORKFLOW_ARG = z.string().describe("The workflow's id or (unambiguous) name.");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const runLine = (run: WorkflowRunSummary): string =>
  `Run ${run.id}: ${run.status} · ${run.trigger} · started ${when(run.startedAt)}${
    run.finishedAt ? ` · finished ${when(run.finishedAt)}` : ""
  }${run.error ? ` — ${run.error}` : ""}`;

/** Who a workflow runs as. */
const executorLine = (workflow: WorkflowSummary): string =>
  `Runs as: ${
    workflow.executor
      ? `${workflow.executor.name} <${workflow.executor.email}> (agent nodes use their agents and model secrets)`
      : "nobody: an admin must take it over (update_workflow take_over) before its agent nodes can run"
  }${
    workflow.handover
      ? ` · handed to ${workflow.handover.to.name} <${workflow.handover.to.email}> (waiting for them to accept it; update_workflow hand_over_to: none cancels)`
      : ""
  }`;

function workflowLine(workflow: WorkflowSummary): string {
  const last = workflow.lastRun ? ` · last run ${workflow.lastRun.status} (${when(workflow.lastRun.startedAt)})` : " · never run";
  return `- "${workflow.name}" — id ${workflow.id} · ${workflow.active ? "on" : "off"} · ${workflow.trigger.description} · runs as ${
    workflow.executor?.name ?? "nobody (take it over)"
  }${workflow.handover ? ` · handed to ${workflow.handover.to.name}` : ""}${last}${
    workflow.description ? ` · ${clip(workflow.description, 160)}` : ""
  }`;
}

function graphText(workflow: WorkflowDetail): string {
  const nodes = workflow.graph.nodes
    .map(
      (node) =>
        `- ${node.name} (${node.config.kind}) — id ${node.id}${
          node.config.kind === "agent" ? ` · agent ${node.config.agentId}` : ""
        }\n  ${clip(JSON.stringify(node.config), 600)}`
    )
    .join("\n");
  const edges = workflow.graph.edges
    .map((edge) => `- ${edge.from} → ${edge.to}`)
    .join("\n");
  return [
    `${workflow.name} — id ${workflow.id} · ${workflow.active ? "on" : "off"}`,
    executorLine(workflow),
    `Trigger: ${workflow.trigger.description}${
      workflow.trigger.nextRunAt ? ` (next ${when(workflow.trigger.nextRunAt)})` : ""
    }`,
    workflow.description ? `Description: ${workflow.description}` : "",
    "",
    `Nodes (${workflow.graph.nodes.length}):`,
    nodes || "- (none)",
    "",
    `Edges (${workflow.graph.edges.length}):`,
    edges || "- (none)",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function runText(detail: WorkflowRunDetail, includeLogs: boolean): string {
  const nodes = detail.nodes.map(
    (node) =>
      `- ${node.name} (${node.kind}): ${node.status}${
        node.finishedAt ? ` · ${when(node.finishedAt)}` : ""
      }${node.error ? ` — ${node.error}` : ""}${
        node.sessionId ? ` · session ${node.sessionId}` : ""
      }${
        node.output ? `\n  ${clip(node.output, 1_500)}` : ""
      }`
  );
  const logs = includeLogs
    ? ["", `Logs (${detail.logs.length}):`, ...detail.logs.map((log) => `- [${log.level}] ${log.at.slice(11, 19)} ${log.message}`)]
    : [];
  return [
    runLine(detail.run),
    "",
    `Nodes (${detail.nodes.length}):`,
    ...(nodes.length ? nodes : ["- (none)"]),
    ...logs,
  ].join("\n");
}

/** A workflow's settings, as the editor's header and trigger panel show them. */
function settingsText(workflow: WorkflowDetail): string {
  return [
    `${workflow.name} — id ${workflow.id} · ${workflow.active ? "on" : "off"}`,
    executorLine(workflow),
    `Trigger: ${workflow.trigger.description}${
      workflow.trigger.nextRunAt ? ` (next ${when(workflow.trigger.nextRunAt)})` : ""
    }`,
    workflow.description ? `Description: ${workflow.description}` : "",
    `Nodes (${workflow.graph.nodes.length}): ${workflow.graph.nodes
      .map((node) => `${node.name} [${node.config.kind}]`)
      .join(", ")}`,
    `Edges: ${workflow.graph.edges.length}`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

const TRIGGER_DEFAULT_NAMES = new Set<string>(Object.values(WORKFLOW_TRIGGER_DEFAULT_NAMES));

/**
 * A trigger in the tools' spelling (snake_case), which is friendlier to models
 * than the graph's stored camelCase config. `triggerConfig` turns it into the
 * shape `parseWorkflowGraph` accepts.
 */
const TRIGGER_SCHEMA = z.object({
  kind: z
    .enum(WORKFLOW_TRIGGER_KINDS)
    .describe(
      "What starts a run: manual (press Run), schedule (interval), webhook (secret link), task_event (the task board changes) or session_event (a chat session changes)."
    ),
  every_minutes: z
    .number()
    .int()
    .min(MIN_SCHEDULE_INTERVAL_MINUTES)
    .max(MAX_SCHEDULE_INTERVAL_MINUTES)
    .optional()
    .describe("Schedule only: how often to run, in whole minutes (1–525600)."),
  start_at: z
    .string()
    .optional()
    .describe(
      "Schedule only: ISO 8601 instant the interval is anchored to (e.g. the next 09:00 with every_minutes 1440). Omit to count from now."
    ),
  overlap: z
    .enum(WORKFLOW_SCHEDULE_OVERLAPS)
    .optional()
    .describe(
      `Schedule only: what happens when a run is due while another run of the workflow is still going. queue: one run waits and starts as soon as that one ends. skip: no run until the next scheduled time. allow: it starts anyway, in parallel. Default ${DEFAULT_SCHEDULE_OVERLAP}.`
    ),
  on: z
    .string()
    .optional()
    .describe(
      `task_event: ${WORKFLOW_TASK_EVENTS.join(", ")}. session_event: ${WORKFLOW_SESSION_EVENTS.join(", ")}.`
    ),
  to: z
    .string()
    .optional()
    .describe(
      `task_event status_changed: only this status (${TASK_STATUSES.join(", ")}). task_event priority_changed: only this priority (${TASK_PRIORITIES.join(", ")}). session_event run_finished: only completed, failed or cancelled. Omit for any.`
    ),
  by: z
    .enum(["any", "user", "agent"])
    .optional()
    .describe("task_event comment_added only: who must have commented (default any)."),
  to_member: z
    .string()
    .optional()
    .describe(
      "task_event assigned only: the member (email, name or user id, or `me`) the task must be assigned to. Omit for anyone."
    ),
  label: z
    .string()
    .optional()
    .describe("task_event label_added only: the label (name or id) a task must get. Omit for any label."),
});

/** The graph, as `PUT` expects it. Configs are checked by `parseWorkflowGraph`. */
const GRAPH_SCHEMA = z
  .object({
    nodes: z.array(
      z.object({
        id: z.string().describe("A-Z, a-z, 0-9, _ or -, at most 64 chars."),
        name: z
          .string()
          .describe(
            "Shown in the editor; prompts read its output as {{name.output}}, or one value of a JSON output with a path: {{Webhook trigger.output.webhook.body.user.email}}, {{name.output.items[0].id}}."
          ),
        config: z
          .record(z.string(), z.unknown())
          .describe(
            'The node config, by kind: trigger {kind:"manual"|"webhook"} | {kind:"schedule", everyMinutes, startAt?, overlap?:"queue"|"skip"|"allow"} | {kind:"task_event", on, to?|by?|toUserId?|labelId?} | {kind:"session_event", on, to?}; agent {kind:"agent", agentId (an agent of the workflow executor), prompt}; output {kind:"output", type:"notification", title, body} or {kind:"output", type:"webhook", url, method, apiKey, body}. '
          ),
        position: z
          .object({ x: z.number(), y: z.number() })
          .optional()
          .describe("Where the editor draws it; omit to let the canvas place it."),
      })
    ),
    edges: z.array(
      z.object({ from: z.string().describe("The source node's id."), to: z.string().describe("The target node's id.") })
    ),
  })
  .describe(
    "The whole graph: exactly one trigger node, every other node reachable from it, no loops. Passing the graph replaces every node and edge."
  );

type TriggerInput = z.infer<typeof TRIGGER_SCHEMA>;

/** The trigger config the graph stores, or a sentence saying what is missing. */
async function triggerConfig(
  client: ApexClient,
  workspace: string,
  input: TriggerInput
): Promise<WorkflowTriggerConfig> {
  switch (input.kind) {
    case "manual":
      return { kind: "manual" };
    case "webhook":
      return { kind: "webhook" };
    case "schedule": {
      if (input.every_minutes === undefined) {
        throw new ApexInputError("A schedule trigger needs `every_minutes`.");
      }
      const config: WorkflowScheduleConfig = { kind: "schedule", everyMinutes: input.every_minutes };
      if (input.start_at !== undefined) {
        const start = Date.parse(input.start_at);
        if (Number.isNaN(start)) {
          throw new ApexInputError("`start_at` must be an ISO 8601 date and time.");
        }
        config.startAt = new Date(start).toISOString();
      }
      if (input.overlap !== undefined) config.overlap = input.overlap;
      return config;
    }
    case "task_event": {
      const on = input.on as WorkflowTaskEventKind | undefined;
      if (!on || !(WORKFLOW_TASK_EVENTS as readonly string[]).includes(on)) {
        throw new ApexInputError(
          `A task_event trigger needs \`on\` as one of: ${WORKFLOW_TASK_EVENTS.join(", ")}.`
        );
      }
      switch (on) {
        case "created":
        case "completed":
        case "reopened":
          return { kind: "task_event", on };
        case "status_changed": {
          if (input.to !== undefined && !isTaskStatus(input.to)) {
            throw new ApexInputError(`\`to\` must be a task status: ${TASK_STATUSES.join(", ")}.`);
          }
          return { kind: "task_event", on, to: input.to ?? null };
        }
        case "priority_changed": {
          if (input.to !== undefined && !isTaskPriority(input.to)) {
            throw new ApexInputError(
              `\`to\` must be a priority: ${TASK_PRIORITIES.join(", ")}.`
            );
          }
          return { kind: "task_event", on, to: input.to ?? null };
        }
        case "comment_added":
          return { kind: "task_event", on, by: input.by ?? "any" };
        case "assigned": {
          if (!input.to_member?.trim()) return { kind: "task_event", on, toUserId: null };
          const member = await resolveMember(client, workspace, input.to_member);
          return { kind: "task_event", on, toUserId: member.id };
        }
        case "label_added": {
          if (!input.label?.trim()) return { kind: "task_event", on, labelId: null };
          const [label] = await resolveLabels(client, workspace, [input.label]);
          return { kind: "task_event", on, labelId: label.id };
        }
      }
      throw new ApexInputError(`Unknown task event "${on}".`);
    }
    case "session_event": {
      const on = input.on as WorkflowSessionEventKind | undefined;
      if (!on || !(WORKFLOW_SESSION_EVENTS as readonly string[]).includes(on)) {
        throw new ApexInputError(
          `A session_event trigger needs \`on\` as one of: ${WORKFLOW_SESSION_EVENTS.join(", ")}.`
        );
      }
      if (on === "run_finished") {
        if (
          input.to !== undefined &&
          !(WORKFLOW_SESSION_RUN_OUTCOMES as readonly string[]).includes(input.to)
        ) {
          throw new ApexInputError("`to` must be completed, failed or cancelled for run_finished.");
        }
        return {
          kind: "session_event",
          on,
          to: (input.to as WorkflowSessionRunOutcome | undefined) ?? null,
        };
      }
      return { kind: "session_event", on };
    }
  }
  throw new ApexInputError(`Unknown trigger kind "${input.kind}".`);
}

/** Validate a graph the tool was handed, with the same validator the API uses. */
function checkedGraph(input: unknown): WorkflowGraph {
  const parsed = parseWorkflowGraph(input);
  if (!parsed.ok) throw new ApexInputError(`That graph isn't valid: ${parsed.error}`);
  return parsed.graph;
}

/** Replace the graph's trigger node's config (and default name), keeping the rest. */
function applyTrigger(
  graph: WorkflowGraph,
  config: WorkflowTriggerConfig,
  name?: string
): WorkflowGraph {
  const trigger = graph.nodes.find((node) => isWorkflowTriggerKind(node.config.kind));
  if (!trigger) throw new ApexInputError("The workflow has no trigger node to change.");
  const renamed = name?.trim()
    ? name.trim()
    : TRIGGER_DEFAULT_NAMES.has(trigger.name.trim())
      ? WORKFLOW_TRIGGER_DEFAULT_NAMES[config.kind]
      : trigger.name;
  return {
    ...graph,
    nodes: graph.nodes.map((node) =>
      node.id === trigger.id ? { ...node, name: renamed, config } : node
    ),
  };
}

/** A new graph that is just a trigger. */
function triggerGraph(config: WorkflowTriggerConfig, name?: string): WorkflowGraph {
  return applyTrigger(
    emptyWorkflowGraph(),
    config,
    name ?? WORKFLOW_TRIGGER_DEFAULT_NAMES[config.kind]
  );
}

export function registerWorkflowTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_workflows",
    {
      title: "List workflows",
      description:
        "List a workspace's workflows: whether each is on, what starts it, and when it last ran. Pass a workflow id or name to the other workflow tools.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const workflows = await ctx.client.workflows(workspace);
        if (!workflows.length) return ok(`No workflows in ${workspace}. A workspace admin creates one with create_workflow.`);
        return ok([`Workflows in ${workspace} (${workflows.length}):`, ...workflows.map(workflowLine)].join("\n"));
      })
  );

  server.registerTool(
    "get_workflow",
    {
      title: "Read a workflow",
      description:
        "Read one workflow: its trigger, description and graph (nodes and edges). Use list_workflows to find it; update_workflow changes it.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        const workflow = await ctx.client.workflow(workspace, summary.id);
        return ok(graphText(workflow));
      })
  );

  server.registerTool(
    "create_workflow",
    {
      title: "Create a workflow",
      description:
        "Create a workflow (workspace admins only). Without a graph it starts with a trigger only: a manual one unless `trigger` says otherwise. Pass `graph` to create it with agent and output nodes already wired. Returns its id for run_workflow and the other workflow tools.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        name: z
          .string()
          .min(1)
          .max(MAX_WORKFLOW_NAME_CHARS)
          .describe("The workflow's name, shown in the list and the editor."),
        description: z
          .string()
          .max(MAX_WORKFLOW_DESCRIPTION_CHARS)
          .optional()
          .describe("What the workflow is for."),
        trigger: TRIGGER_SCHEMA.optional().describe(
          "What starts it. Omit with no graph for a manual trigger."
        ),
        trigger_name: z
          .string()
          .optional()
          .describe("The trigger node's name (default: the kind's usual name)."),
        graph: GRAPH_SCHEMA.optional().describe(
          "A full graph to create the workflow with. Don't pass `trigger` too: the graph has its own trigger node."
        ),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        if (args.graph && args.trigger) {
          throw new ApexInputError(
            "Pass either `graph` (with its trigger node) or `trigger`, not both."
          );
        }
        if (args.trigger_name !== undefined && !args.trigger) {
          throw new ApexInputError("`trigger_name` goes with `trigger`.");
        }
        const graph = args.graph
          ? checkedGraph(args.graph)
          : args.trigger
            ? triggerGraph(
                await triggerConfig(ctx.client, workspace, args.trigger),
                args.trigger_name
              )
            : undefined;
        const workflow = await ctx.client.createWorkflow(workspace, {
          name: args.name,
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(graph ? { graph } : {}),
        });
        return ok(
          [
            "Created the workflow:",
            settingsText(workflow),
            "",
            "Wire nodes with update_workflow's `graph`, or change only the trigger with `trigger`. Run it with run_workflow.",
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "update_workflow",
    {
      title: "Change a workflow",
      description:
        "Change a workflow's settings (workspace admins only): its name and description, whether it is on (`active`), its trigger or whole graph, and who it runs as (`take_over` to run it as you, or `hand_over_to` to ask another member to take it over). Pass only what changes. Changes apply to the next run; a running run keeps the graph it started with.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
        name: z.string().min(1).max(MAX_WORKFLOW_NAME_CHARS).optional().describe("A new name."),
        description: z
          .string()
          .max(MAX_WORKFLOW_DESCRIPTION_CHARS)
          .optional()
          .describe("A new description; \"\" clears it."),
        active: z
          .boolean()
          .optional()
          .describe(
            "Turn the workflow on or off. Off: its schedule, webhook, task and session triggers start no runs; Run still works. On: they start again."
          ),
        trigger: TRIGGER_SCHEMA.optional().describe(
          "Replace just the trigger (the rest of the graph stays)."
        ),
        trigger_name: z
          .string()
          .optional()
          .describe("Rename the trigger node while changing its trigger."),
        graph: GRAPH_SCHEMA.optional().describe(
          "Replace the whole graph. Don't pass `trigger` too."
        ),
        take_over: z
          .boolean()
          .optional()
          .describe(
            "true makes you the workflow's executor: it runs as you, with your agents and model secrets. Its agent nodes must then name your agents (pass `graph` with them if they don't)."
          ),
        hand_over_to: z
          .string()
          .optional()
          .describe(
            "Ask a workspace member (email, name or user id; `none` cancels a pending request) to take the workflow over. It keeps its current executor until they accept it in the editor with their own agents and model secrets."
          ),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        if (args.graph && args.trigger) {
          throw new ApexInputError(
            "Pass either `graph` (with its trigger node) or `trigger`, not both."
          );
        }
        if (args.trigger_name !== undefined && !args.trigger) {
          throw new ApexInputError("`trigger_name` goes with `trigger`.");
        }
        if (args.take_over && args.hand_over_to !== undefined) {
          throw new ApexInputError("Pass either `take_over` or `hand_over_to`, not both.");
        }
        const patch: UpdateWorkflowRequest = {};
        if (args.name !== undefined) patch.name = args.name;
        if (args.description !== undefined) patch.description = args.description;
        if (args.active !== undefined) patch.active = args.active;
        if (args.take_over) patch.executorId = (await ctx.client.me()).user.id;
        if (args.hand_over_to !== undefined) {
          const value = args.hand_over_to.trim();
          patch.handoverTo =
            value.toLowerCase() === "none"
              ? null
              : (await resolveMember(ctx.client, workspace, value)).id;
        }
        if (args.graph) {
          patch.graph = checkedGraph(args.graph);
        } else if (args.trigger) {
          const current = await ctx.client.workflow(workspace, summary.id);
          patch.graph = applyTrigger(
            current.graph,
            await triggerConfig(ctx.client, workspace, args.trigger),
            args.trigger_name
          );
        }
        if (!Object.keys(patch).length) {
          throw new ApexInputError(
            "Pass at least one change: name, description, active, trigger, graph, take_over or hand_over_to."
          );
        }
        const workflow = await ctx.client.updateWorkflow(workspace, summary.id, patch);
        return ok([`Updated "${workflow.name}":`, settingsText(workflow)].join("\n"));
      })
  );

  server.registerTool(
    "delete_workflow",
    {
      title: "Delete a workflow",
      description:
        "Delete a workflow with its runs (workspace admins only). Running runs are cancelled first. The workflow and its history can't be restored.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        await ctx.client.deleteWorkflow(workspace, summary.id);
        return ok(`Deleted "${summary.name}" and its runs.`);
      })
  );

  server.registerTool(
    "rotate_workflow_webhook",
    {
      title: "Create a workflow's webhook link",
      description:
        "Create (or replace) the secret link that starts a workflow (workspace admins only). The workflow's trigger must be webhook. The link is shown once: Apex stores only its hash. Rotating breaks the old link.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        const secret = await ctx.client.rotateWorkflowWebhook(workspace, summary.id);
        const link = `${ctx.client.baseUrl}${secret.path}/${secret.secret}`;
        return ok(
          [
            `Webhook link for "${summary.name}" — id ${summary.id}:`,
            link,
            "",
            `Created ${when(secret.createdAt)} (hint ${secret.hint}). This is the only time the secret is shown.`,
            "POST to the link to start a run (the workflow must be on). If the link is lost, rotate it again; revoke_workflow_webhook stops it.",
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "revoke_workflow_webhook",
    {
      title: "Revoke a workflow's webhook link",
      description:
        "Revoke a workflow's webhook secret so its old link stops working (workspace admins only). The trigger stays; rotate a new link when needed.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        await ctx.client.revokeWorkflowWebhook(workspace, summary.id);
        return ok(`Revoked the webhook link of "${summary.name}". The old link no longer works.`);
      })
  );

  server.registerTool(
    "run_workflow",
    {
      title: "Run a workflow",
      description:
        "Start a workflow's manual run now. Returns the run immediately; pass wait_seconds to wait for it to finish, or use get_workflow_run later.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(900)
          .optional()
          .describe("How long to wait for the run to finish (default 0, don't wait)."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        const run = await ctx.client.runWorkflow(workspace, summary.id);
        const wait = args.wait_seconds ?? 0;
        if (!wait) {
          return ok(
            `Started "${summary.name}": ${runLine(run)}. Use get_workflow_run to follow it.`
          );
        }
        const deadline = Date.now() + wait * 1000;
        let current = run;
        while (current.status === "running" && Date.now() < deadline) {
          await sleep(Math.min(2_500, Math.max(0, deadline - Date.now())));
          const detail = await ctx.client.workflowRun(workspace, summary.id, run.id);
          current = detail.run;
          if (current.status !== "running") {
            return ok(`"${summary.name}" finished.\n\n${runText(detail, false)}`);
          }
        }
        return ok(
          `"${summary.name}": ${runLine(current)}\n\nStill running after ${wait}s. Call get_workflow_run with workflow ${summary.id} and run_id ${run.id} to follow it.`
        );
      })
  );

  server.registerTool(
    "list_workflow_runs",
    {
      title: "List workflow runs",
      description: "List a workflow's runs, newest first, with status and trigger.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
        limit: z.number().int().min(1).max(100).optional().describe("Most runs to list (default 20)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        const runs = await ctx.client.workflowRuns(workspace, summary.id);
        const limit = args.limit ?? 20;
        const shown = runs.slice(0, limit);
        if (!runs.length) return ok(`"${summary.name}" has never run.`);
        return ok(
          [
            `Runs of "${summary.name}": ${runs.length}${runs.length > shown.length ? ` (showing ${shown.length})` : ""}`,
            ...shown.map((run) => `- ${runLine(run)}`),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "get_workflow_run",
    {
      title: "Read a workflow run",
      description:
        "Read one workflow run: every node's status, the agent outputs, and optionally the run log.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
        run_id: z.string().describe("The run's id from run_workflow or list_workflow_runs."),
        include_logs: z.boolean().optional().describe("Include the run log (default false)."),
        after_log: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Only log lines newer than this id, to poll a running workflow."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        const detail = await ctx.client.workflowRun(
          workspace,
          summary.id,
          args.run_id,
          args.after_log
        );
        return ok(runText(detail, args.include_logs ?? false));
      })
  );

  server.registerTool(
    "cancel_workflow_run",
    {
      title: "Cancel a workflow run",
      description: "Cancel a running workflow run. Idempotent: returns the run as it now is.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        workflow: WORKFLOW_ARG,
        run_id: z.string().describe("The run's id."),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const summary = await resolveWorkflow(ctx.client, workspace, args.workflow);
        if (!args.run_id) throw new ApexInputError("Pass the run's id.");
        const run = await ctx.client.cancelWorkflowRun(workspace, summary.id, args.run_id);
        return ok(`Cancelled: ${runLine(run)}`);
      })
  );
}
