// Contract for workspace workflows: node graphs the backend executes one node
// at a time. Shared by the app's
// frontend (editor, runs screens) and backend (validation, storage, engine).
//
// A workflow is a graph of nodes. The first node is a trigger; a workflow has
// exactly one. Five trigger kinds exist: `manual` (a member presses Run),
// `schedule` (runs on an interval, swept from the backend), `webhook` (an
// external caller POSTs to a secret link), `task_event` (a task on the
// workspace's board is created, moves, is commented on, …) and `session_event`
// (a member's chat session is created, gets a prompt, its run ends, …). Every
// trigger but `manual` delivers an event payload as its output, so later
// prompts can read `{{Trigger name.output}}`. Agent nodes send a prompt to one of the
// workspace's registered agents and wait for its reply, which becomes the
// node's output. A prompt can read the output of any node that runs before it
// with a variable, `{{Node name.output}}` (see "Variables" below). Future node
// kinds (HTTP calls, delays, …) extend `WorkflowNodeConfig`; kinds that need a
// sandbox go through the run queue exactly as agent nodes do, and kinds that
// don't run in the backend process.
//
// `output` nodes are what a run delivers when it ends: `notification` writes
// an item to every member's inbox (title and body, variables allowed), and
// `webhook` calls a URL (optional API key, optional body template, variables
// allowed). They execute in the backend process, inside the same transaction
// that advances the run, and their result is recorded as the node's output so
// later nodes can read it like any other. More output types (email, chat, …)
// extend `WorkflowOutputType`.
//
// The graph is stored as JSON in one column and validated everywhere it
// enters: `parseWorkflowGraph` is the single validator, used by the API on
// every write and by the editor before offering to save.

import {
  isTaskPriority,
  isTaskStatus,
  type TaskAssigneeRef,
  type TaskLabelRef,
  type TaskPriority,
  type TaskStatus,
  taskPriorityLabel,
  taskStatusLabel,
} from "./tasks.ts";
import type { RunStatus } from "./sessions.ts";

/** Longest workflow name. */
export const MAX_WORKFLOW_NAME_CHARS = 80;
/** Longest workflow description. */
export const MAX_WORKFLOW_DESCRIPTION_CHARS = 500;
/** Longest node name. */
export const MAX_WORKFLOW_NODE_NAME_CHARS = 80;
/** Nodes per workflow, including the trigger. */
export const MAX_WORKFLOW_NODES = 20;
/** Edges per workflow. */
export const MAX_WORKFLOW_EDGES = 40;
/** Longest prompt an agent node may carry. */
export const MAX_WORKFLOW_PROMPT_CHARS = 20_000;
/** Longest single log line a run may write. */
export const MAX_WORKFLOW_LOG_CHARS = 2_000;
/**
 * Most characters one `{{node.output}}` variable puts into a prompt; a longer
 * output is cut there with a note, so a chatty node can't blow up the next
 * prompt.
 */
export const MAX_WORKFLOW_VARIABLE_CHARS = 50_000;
/** Largest |x| or |y| of a node on the editor canvas. */
export const MAX_WORKFLOW_COORDINATE = 100_000;
/** Shortest schedule interval, in minutes. */
export const MIN_SCHEDULE_INTERVAL_MINUTES = 1;
/** Longest schedule interval, in minutes (a year). */
export const MAX_SCHEDULE_INTERVAL_MINUTES = 525_600;
/** Longest webhook request body kept, in characters. */
export const MAX_WEBHOOK_BODY_CHARS = 262_144;
/** Longest notification title an output node may carry. */
export const MAX_WORKFLOW_OUTPUT_TITLE_CHARS = 300;
/** Longest notification or request body an output node may carry. */
export const MAX_WORKFLOW_OUTPUT_BODY_CHARS = 20_000;
/** Longest URL a webhook output node may call. */
export const MAX_WORKFLOW_OUTPUT_URL_CHARS = 2_000;
/** Longest API key a webhook output node may carry. */
export const MAX_WORKFLOW_OUTPUT_API_KEY_CHARS = 2_000;

/** Node and edge ids inside a graph. */
export const WORKFLOW_NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Every trigger kind; a valid graph has exactly one trigger node. */
export const WORKFLOW_TRIGGER_KINDS = [
  "manual",
  "schedule",
  "webhook",
  "task_event",
  "session_event",
] as const;

export type WorkflowTriggerKind = (typeof WORKFLOW_TRIGGER_KINDS)[number];

export const isWorkflowTriggerKind = (value: unknown): value is WorkflowTriggerKind =>
  typeof value === "string" && (WORKFLOW_TRIGGER_KINDS as readonly string[]).includes(value);

/** Every output type; a run's deliveries, executed when the node runs. */
export const WORKFLOW_OUTPUT_TYPES = ["notification", "webhook"] as const;

export type WorkflowOutputType = (typeof WORKFLOW_OUTPUT_TYPES)[number];

export const isWorkflowOutputType = (value: unknown): value is WorkflowOutputType =>
  typeof value === "string" && (WORKFLOW_OUTPUT_TYPES as readonly string[]).includes(value);

/** The HTTP methods a webhook output node may call with. */
export const WORKFLOW_OUTPUT_WEBHOOK_METHODS = ["POST", "PUT", "PATCH"] as const;

export type WorkflowOutputWebhookMethod = (typeof WORKFLOW_OUTPUT_WEBHOOK_METHODS)[number];

/** Every node kind, trigger kinds included; discriminates `WorkflowNode.config`. */
export type WorkflowNodeKind = WorkflowTriggerKind | "agent" | "output";

/**
 * What a due schedule does while a run of the workflow (whatever started it)
 * is still going:
 *
 * - `queue`: one run waits and starts as soon as the current one ends. Instants
 *   that pass meanwhile add no more runs.
 * - `skip`: no run; the next one starts at the next scheduled instant.
 * - `allow`: the run starts anyway, in parallel.
 */
export const WORKFLOW_SCHEDULE_OVERLAPS = ["queue", "skip", "allow"] as const;

export type WorkflowScheduleOverlap = (typeof WORKFLOW_SCHEDULE_OVERLAPS)[number];

/** What a schedule without `overlap` does, as every schedule did before there was a choice. */
export const DEFAULT_SCHEDULE_OVERLAP: WorkflowScheduleOverlap = "queue";

export const isWorkflowScheduleOverlap = (value: unknown): value is WorkflowScheduleOverlap =>
  typeof value === "string" && (WORKFLOW_SCHEDULE_OVERLAPS as readonly string[]).includes(value);

/** `manual`: the run starts when a member presses Run. */
export type WorkflowManualConfig = { kind: "manual" };

/**
 * `schedule`: the backend starts a run every `everyMinutes`.
 *
 * With `startAt`, runs are anchored to that instant (e.g. 09:00 local time
 * every day: `startAt` at the first 09:00 and `everyMinutes: 1440`); without
 * it the first run is one interval after the workflow was saved. Missed runs
 * are not replayed: the next future instant is used.
 */
export type WorkflowScheduleConfig = {
  kind: "schedule";
  everyMinutes: number;
  /** ISO 8601 instant the interval is anchored to; absent means "from now". */
  startAt?: string;
  /** What happens when a run is due while another is going; absent means `DEFAULT_SCHEDULE_OVERLAP`. */
  overlap?: WorkflowScheduleOverlap;
};

/** `webhook`: an external caller POSTs to a secret link. */
export type WorkflowWebhookConfig = { kind: "webhook" };

/** What a task-event trigger watches for, without the `kind` tag. */
export const WORKFLOW_TASK_EVENTS = [
  "created",
  "status_changed",
  "completed",
  "reopened",
  "comment_added",
  "assigned",
  "priority_changed",
  "label_added",
] as const;

export type WorkflowTaskEventKind = (typeof WORKFLOW_TASK_EVENTS)[number];

/**
 * One task-event filter: which event fires the workflow, plus the filter the
 * editor offers for that event (`to`, `by`, `toUserId`, `labelId`). A null
 * filter means "any".
 */
export type WorkflowTaskEventFilter =
  | { on: "created" }
  | { on: "status_changed"; to: TaskStatus | null }
  | { on: "completed" }
  | { on: "reopened" }
  | { on: "comment_added"; by: "any" | "user" | "agent" }
  /** `toUserId`: the member the task was assigned to (tasks are assigned to people). */
  | { on: "assigned"; toUserId: string | null }
  | { on: "priority_changed"; to: TaskPriority | null }
  | { on: "label_added"; labelId: string | null };

/** `task_event`: the backend starts a run when a task on the board changes. */
export type WorkflowTaskEventConfig = { kind: "task_event" } & WorkflowTaskEventFilter;

/** What a session-event trigger watches for, without the `kind` tag. */
export const WORKFLOW_SESSION_EVENTS = [
  "created",
  "prompt_sent",
  "run_finished",
  "archived",
  "unarchived",
  "deleted",
] as const;

export type WorkflowSessionEventKind = (typeof WORKFLOW_SESSION_EVENTS)[number];

/** The ways a chat session's run can end, for a `run_finished` filter. */
export const WORKFLOW_SESSION_RUN_OUTCOMES = [
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly RunStatus[];

export type WorkflowSessionRunOutcome = (typeof WORKFLOW_SESSION_RUN_OUTCOMES)[number];

export const isWorkflowSessionRunOutcome = (value: unknown): value is WorkflowSessionRunOutcome =>
  typeof value === "string" &&
  (WORKFLOW_SESSION_RUN_OUTCOMES as readonly string[]).includes(value);

/**
 * One session-event filter: which event fires the workflow. `run_finished` can
 * narrow to one outcome; every other event needs nothing more.
 */
export type WorkflowSessionEventFilter =
  | { on: "created" }
  | { on: "prompt_sent" }
  | { on: "run_finished"; to: WorkflowSessionRunOutcome | null }
  | { on: "archived" }
  | { on: "unarchived" }
  | { on: "deleted" };

/**
 * `session_event`: the backend starts a run when one of the workspace's chat
 * sessions changes. Only members' chats fire events (not subagent or workflow
 * transcripts), so what a member does in their sidebar can drive a workflow.
 */
export type WorkflowSessionEventConfig = { kind: "session_event" } & WorkflowSessionEventFilter;

/** Sends `prompt` to the workspace agent `agentId` and waits for its reply. */
export type WorkflowAgentConfig = {
  kind: "agent";
  /** One of the executor's agents in this workspace (`agents.id`), any role. */
  agentId: string;
  prompt: string;
};

/**
 * `notification`: writes an item to every workspace member's inbox when the
 * node runs. The title and body are rendered from earlier nodes' outputs,
 * like a prompt, and the delivery is recorded as the node's output, so a
 * later node can read what was sent.
 */
export type WorkflowOutputNotificationConfig = {
  kind: "output";
  type: "notification";
  /** The inbox item's title, one line. */
  title: string;
  /** The inbox item's body, "" for none. */
  body: string;
};

/**
 * `webhook`: calls a URL when the node runs, with the optional API key as an
 * `Authorization: Bearer` header. The key is stored with the graph, which every
 * workspace member can read — treat it as configuration, not a secret. The
 * call must answer within the engine's timeout; the status and a capped
 * excerpt of the response become the node's output. A non-2xx answer fails
 * the node, like a failed agent run.
 */
export type WorkflowOutputWebhookConfig = {
  kind: "output";
  type: "webhook";
  /** The absolute http(s) URL called. */
  url: string;
  /** The request method; `POST` when absent. */
  method: WorkflowOutputWebhookMethod;
  /** Sent as `Authorization: Bearer …`; "" for none. */
  apiKey: string;
  /** The request body template, rendered like a prompt; "" sends no body. */
  body: string;
};

export type WorkflowOutputConfig =
  | WorkflowOutputNotificationConfig
  | WorkflowOutputWebhookConfig;

export type WorkflowTriggerConfig =
  | WorkflowManualConfig
  | WorkflowScheduleConfig
  | WorkflowWebhookConfig
  | WorkflowTaskEventConfig
  | WorkflowSessionEventConfig;

export type WorkflowNodeConfig = WorkflowTriggerConfig | WorkflowAgentConfig | WorkflowOutputConfig;

/** Where the editor draws a node, in canvas units (top-left corner). */
export type WorkflowNodePosition = { x: number; y: number };

export type WorkflowNode = {
  id: string;
  /**
   * Shown in the editor and the runs, and how prompts refer to the node:
   * `{{name.output}}` (matched ignoring case and repeated spaces).
   */
  name: string;
  config: WorkflowNodeConfig;
  /** Canvas position; absent on graphs saved before the canvas, which are laid out on load. */
  position?: WorkflowNodePosition;
};

/** A directed acyclic graph: every non-trigger node reachable from the trigger. */
export type WorkflowGraph = {
  nodes: WorkflowNode[];
  edges: { from: string; to: string }[];
};

/** The name a new trigger node of each kind gets. */
export const WORKFLOW_TRIGGER_DEFAULT_NAMES: Record<WorkflowTriggerKind, string> = {
  manual: "Manual trigger",
  schedule: "Schedule trigger",
  webhook: "Webhook trigger",
  task_event: "Task event trigger",
  session_event: "Session event trigger",
};

/** The name a new output node of each type gets. */
export const WORKFLOW_OUTPUT_DEFAULT_NAMES: Record<WorkflowOutputType, string> = {
  notification: "Notification",
  webhook: "Webhook call",
};

/** The graph a new workflow starts with: one manual trigger, nothing wired to it. */
export function emptyWorkflowGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: "trigger",
        name: WORKFLOW_TRIGGER_DEFAULT_NAMES.manual,
        config: { kind: "manual" },
      },
    ],
    edges: [],
  };
}

export type GraphParseResult =
  | { ok: true; graph: WorkflowGraph }
  | { ok: false; error: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `raw` is a valid `WorkflowGraph`; the error explains the first problem found. */
export function parseWorkflowGraph(raw: unknown): GraphParseResult {
  if (!isObject(raw)) return { ok: false, error: "The workflow must be an object." };
  if (!Array.isArray(raw.nodes)) return { ok: false, error: "`nodes` must be an array." };
  if (raw.nodes.length < 1) return { ok: false, error: "The workflow needs at least a trigger node." };
  if (raw.nodes.length > MAX_WORKFLOW_NODES) {
    return { ok: false, error: `At most ${MAX_WORKFLOW_NODES} nodes per workflow.` };
  }
  if (!Array.isArray(raw.edges)) return { ok: false, error: "`edges` must be an array." };
  if (raw.edges.length > MAX_WORKFLOW_EDGES) {
    return { ok: false, error: `At most ${MAX_WORKFLOW_EDGES} edges per workflow.` };
  }

  const nodes = new Map<string, WorkflowNode>();
  let triggers = 0;
  for (const rawNode of raw.nodes) {
    if (!isObject(rawNode)) return { ok: false, error: "Every node must be an object." };
    const { id, name, config } = rawNode;
    if (typeof id !== "string" || !WORKFLOW_NODE_ID.test(id)) {
      return { ok: false, error: "Every node needs an id (`A-Za-z0-9_-`, at most 64 chars)." };
    }
    if (nodes.has(id)) return { ok: false, error: `Two nodes share the id "${id}".` };
    if (typeof name !== "string" || !name.trim()) {
      return { ok: false, error: `Node "${id}" needs a name.` };
    }
    if (name.trim().length > MAX_WORKFLOW_NODE_NAME_CHARS) {
      return { ok: false, error: `Node "${id}"'s name is longer than ${MAX_WORKFLOW_NODE_NAME_CHARS} chars.` };
    }
    if (!isObject(config) || typeof config.kind !== "string") {
      return { ok: false, error: `Node "${id}" needs a config with a kind.` };
    }
    const position = parsePosition(rawNode.position);
    if (position === false) {
      return {
        ok: false,
        error: `Node "${id}"'s position must be numbers x and y within ±${MAX_WORKFLOW_COORDINATE}.`,
      };
    }
    const placed = position ? { position } : {};
    if (isWorkflowTriggerKind(config.kind)) {
      triggers++;
      const trigger = parseTriggerConfig(config);
      if (typeof trigger === "string") return { ok: false, error: trigger };
      nodes.set(id, { id, name: name.trim(), config: trigger, ...placed });
      continue;
    }
    if (config.kind === "agent") {
      // The name is valid by now: name the node the way the editor shows it.
      const label = name.trim();
      if (typeof config.agentId !== "string" || !/^[0-9a-f-]{36}$/i.test(config.agentId)) {
        return { ok: false, error: `Node "${label}" must select one of the workspace's agents.` };
      }
      if (typeof config.prompt !== "string" || !config.prompt.trim()) {
        return { ok: false, error: `Node "${label}" needs a prompt.` };
      }
      if (config.prompt.length > MAX_WORKFLOW_PROMPT_CHARS) {
        return { ok: false, error: `Node "${label}"'s prompt is longer than ${MAX_WORKFLOW_PROMPT_CHARS} chars.` };
      }
      nodes.set(id, {
        id,
        name: name.trim(),
        config: { kind: "agent", agentId: config.agentId, prompt: config.prompt },
        ...placed,
      });
      continue;
    }
    if (config.kind === "output") {
      // The name is valid by now: name the node the way the editor shows it.
      const label = name.trim();
      const output = parseOutputConfig(label, config);
      if (typeof output === "string") return { ok: false, error: output };
      nodes.set(id, { id, name: name.trim(), config: output, ...placed });
      continue;
    }
    return { ok: false, error: `Node "${id}" has an unknown kind "${config.kind}".` };
  }

  if (triggers !== 1) {
    return { ok: false, error: "The workflow needs exactly one trigger node." };
  }

  const seen = new Set<string>();
  for (const rawEdge of raw.edges) {
    if (!isObject(rawEdge)) return { ok: false, error: "Every edge must be an object." };
    const { from, to } = rawEdge;
    if (typeof from !== "string" || typeof to !== "string") {
      return { ok: false, error: "Every edge needs `from` and `to` node ids." };
    }
    if (!nodes.has(from) || !nodes.has(to)) {
      return { ok: false, error: "Every edge must connect two nodes of the graph." };
    }
    if (from === to) return { ok: false, error: "A node can't be wired to itself." };
    const key = `${from}->${to}`;
    if (seen.has(key)) return { ok: false, error: "The same edge appears twice." };
    seen.add(key);
  }

  // Every non-trigger node must be reachable from the trigger, and the edges
  // must not loop: walking from the trigger must cover the graph without
  // revisiting a node.
  const trigger = [...nodes.values()].find((n) => isWorkflowTriggerKind(n.config.kind))!;
  const outgoing = new Map<string, string[]>();
  for (const { from, to } of raw.edges as { from: string; to: string }[]) {
    outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
  }
  const visited = new Set<string>([trigger.id]);
  const stack = [trigger.id];
  while (stack.length) {
    const id = stack.pop()!;
    for (const next of outgoing.get(id) ?? []) {
      if (visited.has(next)) continue; // already fine: no cycle through it from here
      visited.add(next);
      stack.push(next);
    }
  }
  if (visited.size !== nodes.size) {
    return { ok: false, error: "Every node must be reachable from the trigger." };
  }

  // A cycle can only exist among reachable nodes; DFS from the trigger with
  // a path set catches it (a node reached twice on one path loops).
  const path = new Set<string>();
  let loop = false;
  const walk = (id: string) => {
    if (loop) return;
    path.add(id);
    for (const next of outgoing.get(id) ?? []) {
      if (path.has(next)) {
        loop = true;
        return;
      }
      walk(next);
      if (loop) return;
    }
    path.delete(id);
  };
  walk(trigger.id);
  if (loop) return { ok: false, error: "The workflow can't loop back on itself." };

  const graph: WorkflowGraph = {
    nodes: [...nodes.values()],
    edges: (raw.edges as { from: string; to: string }[]).map(({ from, to }) => ({ from, to })),
  };

  // Variables last: whether `{{X.output}}` is readable depends on the wiring.
  const [issue] = workflowVariableIssues(graph);
  if (issue) {
    const node = nodes.get(issue.nodeId)!;
    return { ok: false, error: `Node "${node.name}" uses ${issue.text}, but ${issue.message}.` };
  }

  return { ok: true, graph };
}

/** A valid position, `null` when absent, `false` when malformed. */
function parsePosition(raw: unknown): WorkflowNodePosition | null | false {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) return false;
  const { x, y } = raw;
  const ok = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_WORKFLOW_COORDINATE;
  if (!ok(x) || !ok(y)) return false;
  return { x: Math.round(x), y: Math.round(y) };
}

/** A normalized trigger config, or the first problem as a sentence. */
function parseTriggerConfig(raw: Record<string, unknown>): WorkflowTriggerConfig | string {
  switch (raw.kind) {
    case "manual":
      return { kind: "manual" };
    case "webhook":
      return { kind: "webhook" };
    case "schedule": {
      const every = raw.everyMinutes;
      if (
        typeof every !== "number" ||
        !Number.isInteger(every) ||
        every < MIN_SCHEDULE_INTERVAL_MINUTES ||
        every > MAX_SCHEDULE_INTERVAL_MINUTES
      ) {
        return `A schedule needs an interval of whole minutes (${MIN_SCHEDULE_INTERVAL_MINUTES} to ${MAX_SCHEDULE_INTERVAL_MINUTES}).`;
      }
      const config: WorkflowScheduleConfig = { kind: "schedule", everyMinutes: every };
      if (raw.startAt !== undefined && raw.startAt !== null) {
        if (typeof raw.startAt !== "string" || Number.isNaN(Date.parse(raw.startAt))) {
          return "A schedule's start time must be a date and time.";
        }
        config.startAt = new Date(raw.startAt).toISOString();
      }
      if (raw.overlap !== undefined && raw.overlap !== null) {
        if (!isWorkflowScheduleOverlap(raw.overlap)) {
          return `A schedule's overlap must be one of: ${WORKFLOW_SCHEDULE_OVERLAPS.join(", ")}.`;
        }
        config.overlap = raw.overlap;
      }
      return config;
    }
    case "task_event": {
      const on = raw.on;
      switch (on) {
        case "created":
        case "completed":
        case "reopened":
          return { kind: "task_event", on };
        case "status_changed": {
          if (raw.to === undefined || raw.to === null) {
            return { kind: "task_event", on, to: null };
          }
          if (!isTaskStatus(raw.to)) return "A status filter must be one of the task statuses.";
          return { kind: "task_event", on, to: raw.to };
        }
        case "comment_added": {
          const by = raw.by === undefined ? "any" : raw.by;
          if (by !== "any" && by !== "user" && by !== "agent") {
            return "A comment filter must be anyone, a person or an agent.";
          }
          return { kind: "task_event", on, by };
        }
        case "assigned": {
          // `toAgentId` was the filter when agents owned tasks: one arriving
          // now names an agent no task can be assigned to.
          if (raw.toAgentId !== undefined && raw.toAgentId !== null) {
            return "Tasks are assigned to members now: filter the assignee with `toUserId`, a member of this workspace.";
          }
          if (raw.toUserId === undefined || raw.toUserId === null) {
            return { kind: "task_event", on, toUserId: null };
          }
          if (typeof raw.toUserId !== "string" || !/^[0-9a-f-]{36}$/i.test(raw.toUserId)) {
            return "An assignee filter must be a member of this workspace.";
          }
          return { kind: "task_event", on, toUserId: raw.toUserId };
        }
        case "priority_changed": {
          if (raw.to === undefined || raw.to === null) {
            return { kind: "task_event", on, to: null };
          }
          if (!isTaskPriority(raw.to)) return "A priority filter must be one of the task priorities.";
          return { kind: "task_event", on, to: raw.to };
        }
        case "label_added": {
          if (raw.labelId === undefined || raw.labelId === null) {
            return { kind: "task_event", on, labelId: null };
          }
          if (typeof raw.labelId !== "string" || !/^[0-9a-f-]{36}$/i.test(raw.labelId)) {
            return "A label filter must be a label of this workspace.";
          }
          return { kind: "task_event", on, labelId: raw.labelId };
        }
        default:
          return "A task event trigger must watch for created, status_changed, completed, reopened, comment_added, assigned, priority_changed or label_added.";
      }
    }
    case "session_event": {
      const on = raw.on;
      switch (on) {
        case "created":
        case "prompt_sent":
        case "archived":
        case "unarchived":
        case "deleted":
          return { kind: "session_event", on };
        case "run_finished": {
          if (raw.to === undefined || raw.to === null) {
            return { kind: "session_event", on, to: null };
          }
          if (!isWorkflowSessionRunOutcome(raw.to)) {
            return "A run filter must be one outcome: completed, failed or cancelled.";
          }
          return { kind: "session_event", on, to: raw.to };
        }
        default:
          return "A session event trigger must watch for created, prompt_sent, run_finished, archived, unarchived or deleted.";
      }
    }
    default:
      return `Unknown trigger kind "${String(raw.kind)}".`;
  }
}

/** A normalized output config, or the first problem as a sentence. */
function parseOutputConfig(
  label: string,
  raw: Record<string, unknown>
): WorkflowOutputConfig | string {
  if (raw.type === "notification") {
    if (typeof raw.title !== "string" || !raw.title.trim()) {
      return `Node "${label}" needs a title for its notification.`;
    }
    if (raw.title.length > MAX_WORKFLOW_OUTPUT_TITLE_CHARS) {
      return `Node "${label}"'s notification title is longer than ${MAX_WORKFLOW_OUTPUT_TITLE_CHARS} chars.`;
    }
    const body = raw.body ?? "";
    if (typeof body !== "string" || body.length > MAX_WORKFLOW_OUTPUT_BODY_CHARS) {
      return `Node "${label}"'s notification body must be a string of at most ${MAX_WORKFLOW_OUTPUT_BODY_CHARS} chars.`;
    }
    return {
      kind: "output",
      type: "notification",
      title: raw.title.trim(),
      body,
    };
  }
  if (raw.type === "webhook") {
    if (typeof raw.url !== "string" || !raw.url.trim()) {
      return `Node "${label}" needs a URL to call.`;
    }
    const url = raw.url.trim();
    if (url.length > MAX_WORKFLOW_OUTPUT_URL_CHARS) {
      return `Node "${label}"'s URL is longer than ${MAX_WORKFLOW_OUTPUT_URL_CHARS} chars.`;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return `Node "${label}"'s URL must be a valid http(s) URL.`;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `Node "${label}"'s URL must use http or https.`;
    }
    const method = raw.method ?? "POST";
    if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
      return `Node "${label}"'s webhook method must be POST, PUT or PATCH.`;
    }
    const apiKey = raw.apiKey ?? "";
    if (typeof apiKey !== "string" || apiKey.length > MAX_WORKFLOW_OUTPUT_API_KEY_CHARS) {
      return `Node "${label}"'s API key must be a string of at most ${MAX_WORKFLOW_OUTPUT_API_KEY_CHARS} chars.`;
    }
    const body = raw.body ?? "";
    if (typeof body !== "string" || body.length > MAX_WORKFLOW_OUTPUT_BODY_CHARS) {
      return `Node "${label}"'s request body must be a string of at most ${MAX_WORKFLOW_OUTPUT_BODY_CHARS} chars.`;
    }
    return { kind: "output", type: "webhook", url, method, apiKey, body };
  }
  return `Node "${label}" has an unknown output type "${String(raw.type)}".`;
}

/** The trigger node of a valid graph. */
export function workflowTriggerNode(
  graph: Pick<WorkflowGraph, "nodes">
): WorkflowNode | undefined {
  return graph.nodes.find((node) => isWorkflowTriggerKind(node.config.kind));
}

/**
 * The next instant a schedule fires after `now`.
 *
 * `from` anchors an interval without `startAt` to the previous due time, so a
 * sweeper tick a few seconds late doesn't shift every later run; without it
 * the interval starts at `now` (a fresh save). Missed runs aren't replayed.
 */
export function nextScheduledRunAt(
  config: Pick<WorkflowScheduleConfig, "everyMinutes" | "startAt">,
  now: Date,
  from?: Date | null
): Date {
  const interval = config.everyMinutes * 60_000;
  const anchor = config.startAt
    ? Date.parse(config.startAt)
    : (from?.getTime() ?? now.getTime());
  if (Number.isNaN(anchor)) return new Date(now.getTime() + interval);
  if (anchor > now.getTime()) return new Date(anchor);
  const steps = Math.floor((now.getTime() - anchor) / interval) + 1;
  return new Date(anchor + steps * interval);
}

/** "Every 15 minutes", "Every hour", "Every 3 days". */
export function formatScheduleInterval(everyMinutes: number): string {
  if (everyMinutes === 1) return "Every minute";
  if (everyMinutes < 60) return `Every ${everyMinutes} minutes`;
  if (everyMinutes === 60) return "Every hour";
  if (everyMinutes < 1_440) {
    const hours = everyMinutes / 60;
    return Number.isInteger(hours)
      ? `Every ${hours} hours`
      : `Every ${everyMinutes} minutes`;
  }
  if (everyMinutes === 1_440) return "Every day";
  const days = everyMinutes / 1_440;
  return Number.isInteger(days) ? `Every ${days} days` : `Every ${everyMinutes} minutes`;
}

/** Where a workflow's webhook receives calls; the secret is appended to it. */
export const workflowWebhookPath = (workflowId: string) =>
  `/api/hooks/workflows/${workflowId}`;

/**
 * A one-line description of what starts a run, e.g. "Every 6 hours" or
 * "When a task moves to In review". Used by the editor, the workflows list and
 * the engine's log lines, so the wording is the same everywhere.
 */
export function describeWorkflowTrigger(config: WorkflowTriggerConfig): string {
  switch (config.kind) {
    case "manual":
      return "When someone presses Run";
    case "schedule":
      return formatScheduleInterval(config.everyMinutes);
    case "webhook":
      return "When the webhook is called";
    case "task_event":
      switch (config.on) {
        case "created":
          return "When a task is created";
        case "status_changed":
          return config.to
            ? `When a task moves to ${taskStatusLabel(config.to)}`
            : "When a task's status changes";
        case "completed":
          return "When a task is completed";
        case "reopened":
          return "When a task is reopened";
        case "comment_added":
          return config.by === "user"
            ? "When a person comments on a task"
            : config.by === "agent"
              ? "When an agent comments on a task"
              : "When someone comments on a task";
        case "assigned":
          return "When a task's assignee changes";
        case "priority_changed":
          return config.to
            ? `When a task's priority becomes ${taskPriorityLabel(config.to)}`
            : "When a task's priority changes";
        case "label_added":
          return config.labelId ? "When a task gets a specific label" : "When a task gets a label";
      }
    case "session_event":
      switch (config.on) {
        case "created":
          return "When a session is created";
        case "prompt_sent":
          return "When a prompt is sent to a session";
        case "run_finished":
          return config.to === "completed"
            ? "When a session's run succeeds"
            : config.to === "failed"
              ? "When a session's run fails"
              : config.to === "cancelled"
                ? "When a session's run is cancelled"
                : "When a session's run finishes";
        case "archived":
          return "When a session is archived";
        case "unarchived":
          return "When a session is restored";
        case "deleted":
          return "When a session is deleted";
      }
  }
}

/**
 * A one-line description of what an output node delivers, e.g. "Notifies every
 * member's inbox" or "POST https://hooks.example.com/new". Used by the
 * editor's cards and the engine's log lines, like `describeWorkflowTrigger`.
 */
export function describeWorkflowOutput(config: WorkflowOutputConfig): string {
  switch (config.type) {
    case "notification":
      return "Notifies every member's inbox";
    case "webhook":
      return `${config.method} ${config.url}`;
  }
}

// ---------------------------------------------------------------------------
// Task events
//
// A task-event trigger watches the board: `taskEventMatches` decides whether
// what just happened to a task fires it. The dispatcher (`tasks-store.ts`)
// fires one event per change: a status move also fires `completed` when it
// lands on `done`, and `reopened` when the task leaves done/cancelled.
// ---------------------------------------------------------------------------

/** What just happened to a task, for a `task_event` trigger to match. */
export type TaskEvent =
  | { on: "created" }
  | { on: "status_changed"; from: TaskStatus; to: TaskStatus }
  | { on: "completed"; from: TaskStatus }
  | { on: "reopened"; from: TaskStatus; to: TaskStatus }
  | { on: "comment_added"; body: string; by: "user" | "agent" }
  | { on: "assigned"; from: TaskAssigneeRef | null; to: TaskAssigneeRef | null }
  | { on: "priority_changed"; from: TaskPriority; to: TaskPriority }
  /** One event per label a task gets, including those it is created with. */
  | { on: "label_added"; label: TaskLabelRef };

/** Whether a task-event trigger should fire for `event`. */
export function taskEventMatches(
  filter: WorkflowTaskEventFilter,
  event: TaskEvent
): boolean {
  if (filter.on !== event.on) return false;
  switch (filter.on) {
    case "created":
    case "completed":
    case "reopened":
      return true;
    case "status_changed":
      return filter.to === null || (event.on === "status_changed" && filter.to === event.to);
    case "comment_added":
      return filter.by === "any" || (event.on === "comment_added" && filter.by === event.by);
    case "assigned":
      // A filter without `toUserId` was saved by a release that filtered by
      // agent: no task is assigned to an agent any more.
      if (filter.toUserId === undefined) return false;
      return (
        filter.toUserId === null ||
        (event.on === "assigned" && !event.to?.agent && filter.toUserId === event.to?.id)
      );
    case "priority_changed":
      return (
        filter.to === null ||
        (event.on === "priority_changed" && filter.to === event.to)
      );
    case "label_added":
      return (
        filter.labelId === null ||
        (event.on === "label_added" && filter.labelId === event.label.id)
      );
  }
}

/** A task as a trigger payload shows it: everything a workflow can act on. */
export type WorkflowTaskPayload = {
  id: string;
  number: number;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  /** The member the task is assigned to. */
  assignee: TaskAssigneeRef | null;
  /** The names of the task's labels. */
  labels: string[];
  createdAt: string;
  completedAt: string | null;
};

// ---------------------------------------------------------------------------
// Session events
//
// A session-event trigger watches the workspace's chat sessions:
// `sessionEventMatches` decides whether what just happened to one fires it.
// The dispatcher (`sessions-store.ts`, `runs.ts`) fires one event per change,
// inside the transaction that wrote it. Only chats fire events — a subagent's
// or a workflow's own transcript is not on anyone's sidebar, and excluding
// them is also what keeps a workflow's own runs from retriggering it.
// ---------------------------------------------------------------------------

/** What just happened to a chat session, for a `session_event` trigger to match. */
export type WorkflowSessionEvent =
  | { on: "created" }
  | { on: "prompt_sent"; text: string; attachments: string[] }
  | {
      on: "run_finished";
      status: WorkflowSessionRunOutcome;
      runId: string;
      error: string | null;
    }
  | { on: "archived" }
  | { on: "unarchived" }
  | { on: "deleted" };

/** Whether a session-event trigger should fire for `event`. */
export function sessionEventMatches(
  filter: WorkflowSessionEventFilter,
  event: WorkflowSessionEvent
): boolean {
  if (filter.on !== event.on) return false;
  if (filter.on === "run_finished" && event.on === "run_finished") {
    return filter.to === null || filter.to === event.status;
  }
  return true;
}

/** A chat session as a trigger payload shows it: everything a workflow can act on. */
export type WorkflowSessionPayload = {
  id: string;
  title: string;
  /** Always `"chat"`: only chats fire session events. */
  kind: "chat";
  createdAt: string;
  updatedAt: string;
  /** ISO 8601, null while the session is on the sidebar. */
  archivedAt: string | null;
  /** The member whose chat it is; null on sessions from before accounts. */
  owner: { id: string; name: string } | null;
};

/**
 * What a non-manual trigger passes to the run, serialized as the trigger
 * node's output. Prompts read it with `{{Trigger name.output}}`.
 */
export type WorkflowTriggerPayload = {
  trigger: WorkflowTriggerKind;
  /** ISO 8601. */
  at: string;
  schedule?: { everyMinutes: number; scheduledFor: string };
  webhook?: {
    /** Parsed JSON when the request carried some, else the raw text. */
    body: unknown;
    headers: Record<string, string>;
  };
  task?: {
    event: TaskEvent;
    task: WorkflowTaskPayload;
    actor: { kind: "user" } | { kind: "agent"; id: string; name: string };
  };
  session?: {
    event: WorkflowSessionEvent;
    session: WorkflowSessionPayload;
  };
};

// ---------------------------------------------------------------------------
// Variables
//
// A node's templates — an agent's prompt, a notification's title and body, a
// webhook's request body — read an earlier node's output with
// `{{Node name.output}}`. Names match ignoring case and runs of whitespace,
// so `{{ research .output }}` reads the node "Research". The referenced node
// must run before the node that reads it: an ancestor through the edges, so
// the engine has its output when the reader starts (a node starts only once
// all of its predecessors completed). The validator rejects any other
// reference, the editor shows the same issues inline, and the engine
// substitutes the outputs right before the node runs (`renderWorkflowPrompt`).
//
// A path after `.output` picks one value out of a JSON output instead of the
// whole text: `{{Webhook trigger.output.webhook.body.user.email}}`,
// `{{Parse.output.items[0].id}}`, `{{Parse.output["first name"]}}`. Keys are
// written `.key` or `["any key"]`, list items `[0]` (`[-1]` is the last). The
// output is read as JSON — the whole text, or the first fenced code block in
// it, since agents like to fence their JSON — and a string met on the way is
// read as JSON too when the path goes on into it, so a webhook call's response
// body can be read into. Text fills in as written, any other value as JSON; a
// path that leads nowhere fills in as nothing, and the engine logs it.
// Triggers and output nodes have a known output shape, so the validator
// checks their paths as far as that shape goes and suggests the right one
// (`.output.body` on a webhook trigger → `.output.webhook.body`).
//
// The first `.output` ends the node name, so names may contain dots
// (`{{v1.2 notes.output}}`). `{{…}}` text without `.output` is only
// considered in the `name.field` shape: another field is an error only when
// the name is a node's (a typo like `{{Research.ouput}}`), so templates that
// talk about variables, e.g. `{{ user.email }}`, pass through untouched.
// ---------------------------------------------------------------------------

/** The only field a node exposes to later prompts; a path may follow it. */
export const WORKFLOW_OUTPUT_FIELD = "output";
/** Most steps one variable's path may take. */
export const MAX_WORKFLOW_PATH_SEGMENTS = 32;

/** One step of a path into a JSON output: an object key or a list index. */
export type WorkflowPathSegment = string | number;

/** A template of one node that can carry variables: a prompt, title or body. */
export type WorkflowVariableTemplate = "prompt" | "title" | "body";

/** One `{{name.field}}` occurrence in a prompt. */
export type WorkflowVariable = {
  /** The whole token as written, braces included. */
  text: string;
  /** Offsets of `text` in the prompt (`end` exclusive). */
  start: number;
  end: number;
  /** The node name as written, trimmed. */
  nodeName: string;
  field: string;
  /**
   * The path after `.output`, e.g. `["webhook", "body", "items", 0]`; empty
   * reads the whole output (and on any field but `output`).
   */
  path: WorkflowPathSegment[];
  /** The path as written, trimmed (`.webhook.body`), "" for none. */
  pathText: string;
  /** Why the text after `.output` isn't a path; null when it is one. */
  pathError: string | null;
};

/** Why a variable can't be read; `message` completes "…, but". */
export type WorkflowVariableIssue = {
  nodeId: string;
  /** The template the variable is written in; an editor shows one at a time. */
  template: WorkflowVariableTemplate;
  text: string;
  start: number;
  message: string;
};

/** The templates of a node that read `{{X.output}}`, with the field they are. */
export function workflowTemplates(
  node: Pick<WorkflowNode, "config">
): { template: WorkflowVariableTemplate; text: string }[] {
  switch (node.config.kind) {
    case "agent":
      return [{ template: "prompt", text: node.config.prompt }];
    case "output":
      return node.config.type === "notification"
        ? [
            { template: "title", text: node.config.title },
            { template: "body", text: node.config.body },
          ]
        : [{ template: "body", text: node.config.body }];
    default:
      return [];
  }
}

const VARIABLE_TOKEN = /\{\{([^{}]*)\}\}/g;
const FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Where `.output` can end a node name: followed by nothing, a key or an index. */
const OUTPUT_BOUNDARY = /\.\s*output(?=\s*(?:$|[.[]))/g;
/** One path step: `.key`, `[0]` or `["any key"]` (single quotes too). */
const PATH_KEY = /^\.\s*([^\s.[\]"'{}]+)/;
const PATH_INDEX = /^\[\s*(-?\d{1,9})\s*\]/;
const PATH_QUOTED = /^\[\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*\]/;
/** A key `.key` can spell; any other is written `["…"]`. */
const PLAIN_KEY = /^[^\s.[\]"'{}]+$/;

/** The comparable form of a node name: trimmed, single-spaced, lower case. */
export const workflowNameKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** A path as a variable spells it: `.webhook.body`, `.items[0]`, `["first name"]`. */
export function formatWorkflowPath(path: readonly WorkflowPathSegment[]): string {
  return path
    .map((segment) =>
      typeof segment === "number"
        ? `[${segment}]`
        : PLAIN_KEY.test(segment)
          ? `.${segment}`
          : `[${JSON.stringify(segment)}]`
    )
    .join("");
}

/** The variable that reads a node's output (or one value in it), as the editor inserts it. */
export const workflowOutputVariable = (
  nodeName: string,
  path: readonly WorkflowPathSegment[] | string = []
) =>
  `{{${nodeName.trim()}.${WORKFLOW_OUTPUT_FIELD}${
    typeof path === "string" ? path : formatWorkflowPath(path)
  }}}`;

/**
 * Parse the path written after `.output`: `.key`, `["any key"]` and `[0]`
 * steps, spaces allowed between them. The error completes "…, but".
 */
export function parseWorkflowPath(
  text: string
): { ok: true; path: WorkflowPathSegment[] } | { ok: false; error: string } {
  const path: WorkflowPathSegment[] = [];
  let rest = text.trim();
  while (rest) {
    let match: RegExpExecArray | null;
    if ((match = PATH_KEY.exec(rest))) path.push(match[1]);
    else if ((match = PATH_INDEX.exec(rest))) path.push(Number(match[1]));
    else if ((match = PATH_QUOTED.exec(rest))) {
      path.push((match[1] ?? match[2]).replace(/\\(["'\\])/g, "$1"));
    } else {
      const at = rest.length > 24 ? `${rest.slice(0, 24)}…` : rest;
      return {
        ok: false,
        error: `its path breaks at "${at}": write keys as .key or ["any key"] and list items as [0]`,
      };
    }
    rest = rest.slice(match[0].length).trimStart();
  }
  if (path.length > MAX_WORKFLOW_PATH_SEGMENTS) {
    return { ok: false, error: `its path is longer than ${MAX_WORKFLOW_PATH_SEGMENTS} steps` };
  }
  return { ok: true, path };
}

/** A `{{…}}` token's inside as a variable, or null when it isn't one. */
function parseVariableToken(
  inner: string
): Omit<WorkflowVariable, "text" | "start" | "end"> | null {
  for (const boundary of inner.matchAll(OUTPUT_BOUNDARY)) {
    const nodeName = inner.slice(0, boundary.index).trim();
    if (!nodeName) continue;
    const pathText = inner.slice(boundary.index + boundary[0].length).trim();
    const parsed = parseWorkflowPath(pathText);
    return {
      nodeName,
      field: WORKFLOW_OUTPUT_FIELD,
      path: parsed.ok ? parsed.path : [],
      pathText,
      pathError: parsed.ok ? null : parsed.error,
    };
  }
  // No `.output`: the `name.field` shape, split at the last dot.
  const dot = inner.lastIndexOf(".");
  if (dot < 0) return null;
  const nodeName = inner.slice(0, dot).trim();
  const field = inner.slice(dot + 1).trim();
  if (!nodeName || !FIELD.test(field)) return null;
  return { nodeName, field, path: [], pathText: "", pathError: null };
}

/** Every `{{name.field}}` in `prompt`, in order. Other `{{…}}` text is not a variable. */
export function findWorkflowVariables(prompt: string): WorkflowVariable[] {
  const found: WorkflowVariable[] = [];
  for (const match of prompt.matchAll(VARIABLE_TOKEN)) {
    const variable = parseVariableToken(match[1]);
    if (!variable) continue;
    found.push({
      text: match[0],
      start: match.index,
      end: match.index + match[0].length,
      ...variable,
    });
  }
  return found;
}

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

/** The first fenced code block of a text, e.g. an agent's ```json reply. */
const FENCED_BLOCK = /```[^\n`]*\n([\s\S]*?)```/;

/**
 * A node's output read as JSON: the whole text, or else the first fenced code
 * block in it. Only objects and lists count; `undefined` when there is none.
 */
export function parseWorkflowJson(text: string): unknown {
  const trimmed = text.trim();
  for (const candidate of [trimmed, FENCED_BLOCK.exec(trimmed)?.[1].trim()]) {
    if (!candidate || !/^[[{]/.test(candidate)) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Not JSON; try the next candidate.
    }
  }
  return undefined;
}

/**
 * Follow `path` into a node's output. The output is read as JSON
 * (`parseWorkflowJson`), and so is a string the path goes on into. A string
 * key indexes a list when it is a number; negative indexes count from the end.
 */
export function readWorkflowOutputPath(
  output: string | null,
  path: readonly WorkflowPathSegment[]
): { found: true; value: unknown } | { found: false } {
  let value: unknown = output ?? "";
  for (const segment of path) {
    if (typeof value === "string") value = parseWorkflowJson(value);
    if (Array.isArray(value)) {
      const index =
        typeof segment === "number" ? segment : /^-?\d+$/.test(segment) ? Number(segment) : NaN;
      const at = index < 0 ? value.length + index : index;
      if (!Number.isInteger(at) || at < 0 || at >= value.length) return { found: false };
      value = value[at];
    } else if (isObject(value) && hasOwn(value, String(segment))) {
      value = value[String(segment)];
    } else {
      return { found: false };
    }
  }
  return { found: true, value };
}

/** A value a path read, as a template shows it: text as is, anything else as JSON. */
export function formatWorkflowValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value, null, 2);
}

/**
 * What a node's output holds, for checking and suggesting paths: known keys,
 * each a nested shape or `true` for a value of any shape. Agent replies are
 * free text and have none.
 */
export type WorkflowOutputShape = { readonly [key: string]: WorkflowOutputShape | true };

// Most useful keys first: an editor offers them in this order.
const TASK_PAYLOAD_SHAPE: Record<keyof WorkflowTaskPayload, true> = {
  title: true,
  description: true,
  status: true,
  priority: true,
  assignee: true,
  labels: true,
  number: true,
  id: true,
  createdAt: true,
  completedAt: true,
};

const SESSION_PAYLOAD_SHAPE: Record<keyof WorkflowSessionPayload, true> = {
  title: true,
  id: true,
  kind: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
  owner: true,
};

/**
 * Each automatic trigger's `WorkflowTriggerPayload`, the section named after
 * the trigger first. Keep in step with the payloads `workflow-triggers.ts`
 * writes; the tests check them against real ones.
 */
const TRIGGER_PAYLOAD_SHAPES: Record<Exclude<WorkflowTriggerKind, "manual">, WorkflowOutputShape> = {
  schedule: { schedule: { scheduledFor: true, everyMinutes: true }, trigger: true, at: true },
  webhook: { webhook: { body: true, headers: true }, trigger: true, at: true },
  task_event: {
    task: { task: TASK_PAYLOAD_SHAPE, event: true, actor: true },
    trigger: true,
    at: true,
  },
  session_event: {
    session: { event: true, session: SESSION_PAYLOAD_SHAPE },
    trigger: true,
    at: true,
  },
};

/** What an output node records: what it sent, or the answer it got. */
const OUTPUT_RESULT_SHAPES: Record<WorkflowOutputType, WorkflowOutputShape> = {
  notification: { type: true, title: true, recipients: true },
  webhook: { type: true, status: true, body: true },
};

/** The shape of a node's output; null for free text (an agent's reply) or none. */
export function workflowOutputShape(
  config: WorkflowNodeConfig
): WorkflowOutputShape | null {
  if (config.kind === "agent" || config.kind === "manual") return null;
  if (config.kind === "output") return OUTPUT_RESULT_SHAPES[config.type] ?? null;
  return TRIGGER_PAYLOAD_SHAPES[config.kind] ?? null;
}

/**
 * The paths into a node's output an editor offers, deepest first within each
 * section: `.webhook.body`, `.webhook.headers`, `.trigger`, `.at`. Empty for
 * an agent, whose reply has no known shape.
 */
export function workflowOutputPaths(config: WorkflowNodeConfig): string[] {
  const shape = workflowOutputShape(config);
  if (!shape) return [];
  const paths: string[] = [];
  const walk = (at: WorkflowOutputShape, prefix: string[]) => {
    for (const [key, inner] of Object.entries(at)) {
      if (inner === true) paths.push(formatWorkflowPath([...prefix, key]));
      else walk(inner, [...prefix, key]);
    }
  };
  walk(shape, []);
  return paths;
}

/** Most paths `workflowSamplePaths` lists, and how deep it looks. */
const MAX_SAMPLE_PATHS = 80;
const MAX_SAMPLE_DEPTH = 6;

/**
 * The paths to the values in a sample output (a node's output from an earlier
 * run), for an editor to offer: `.webhook.body`, `.webhook.body.user.email`,
 * `.items[0].id`. A list contributes its first item. Empty when the output
 * isn't JSON.
 */
export function workflowSamplePaths(output: string): string[] {
  const root = parseWorkflowJson(output);
  const paths: string[] = [];
  const walk = (value: unknown, prefix: WorkflowPathSegment[]) => {
    if (paths.length >= MAX_SAMPLE_PATHS || prefix.length >= MAX_SAMPLE_DEPTH) return;
    const entries: [WorkflowPathSegment, unknown][] = Array.isArray(value)
      ? value.length
        ? [[0, value[0]]]
        : []
      : isObject(value)
        ? Object.entries(value)
        : [];
    for (const [key, inner] of entries) {
      if (paths.length >= MAX_SAMPLE_PATHS) return;
      const path = [...prefix, key];
      paths.push(formatWorkflowPath(path));
      walk(inner, path);
    }
  };
  walk(root, []);
  return paths;
}

/** Where `key` sits in `shape`, nearest first (`["webhook", "body"]` for "body"). */
function findShapeKey(shape: WorkflowOutputShape, key: string): string[] | null {
  const queue: { at: WorkflowOutputShape; path: string[] }[] = [{ at: shape, path: [] }];
  while (queue.length) {
    const { at, path } = queue.shift()!;
    if (hasOwn(at, key)) return [...path, key];
    for (const [name, inner] of Object.entries(at)) {
      if (inner !== true) queue.push({ at: inner, path: [...path, name] });
    }
  }
  return null;
}

/**
 * Check `path` against a known output shape as far as the shape goes (a value
 * of any shape, like a webhook's body, accepts every path below it). Returns
 * null when it fits, else the first step that doesn't and the path the author
 * most likely meant (`["webhook", "body"]` for `["body"]`), or null for none.
 */
function checkShapePath(
  shape: WorkflowOutputShape,
  path: readonly WorkflowPathSegment[]
): { failsAt: number; keys: string[]; suggestion: WorkflowPathSegment[] | null } | null {
  let at: WorkflowOutputShape | true = shape;
  for (let index = 0; index < path.length; index++) {
    if (at === true) return null;
    const key = String(path[index]);
    if (hasOwn(at, key)) {
      at = at[key];
      continue;
    }
    // The key one level too high (`.body` for `.webhook.body`) is the usual
    // slip: look for it below this step, then anywhere in the shape.
    const prefix = path.slice(0, index);
    const below = findShapeKey(at, key);
    const anywhere = below ? null : findShapeKey(shape, key);
    const rest = path.slice(index + 1);
    return {
      failsAt: index,
      keys: Object.keys(at),
      suggestion: below
        ? [...prefix, ...below, ...rest]
        : anywhere
          ? [...anywhere, ...rest]
          : null,
    };
  }
  return null;
}

/** The variable a reader most likely meant, for messages: the path fitted to the node's shape. */
function suggestedVariable(target: WorkflowNode, path: WorkflowPathSegment[]): string {
  const shape = workflowOutputShape(target.config);
  const fit = shape ? checkShapePath(shape, path) : null;
  return workflowOutputVariable(target.name, fit?.suggestion ?? path);
}

/** Whether a field is a slip of `output` (`ouput`, `Output`, `outptu`). */
function looksLikeOutputField(field: string): boolean {
  const a = field.toLowerCase();
  const b = WORKFLOW_OUTPUT_FIELD;
  // Edit distance, small enough to stop at 2.
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length] <= 2;
}

/** The nodes that always finish before `nodeId` starts: its ancestors through the edges. */
export function workflowUpstreamIds(
  graph: Pick<WorkflowGraph, "edges">,
  nodeId: string
): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const { from, to } of graph.edges) incoming.set(to, [...(incoming.get(to) ?? []), from]);
  const seen = new Set<string>();
  const stack = [...(incoming.get(nodeId) ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id) || id === nodeId) continue;
    seen.add(id);
    stack.push(...(incoming.get(id) ?? []));
  }
  return seen;
}

/**
 * Every variable in the graph's prompts that can't be read where it is
 * written, in node order. Works on unfinished graphs too (an agent node
 * without an agent yet), so the editor can show issues while it is edited.
 */
export function workflowVariableIssues(graph: WorkflowGraph): WorkflowVariableIssue[] {
  const byName = new Map<string, WorkflowNode[]>();
  for (const node of graph.nodes) {
    const key = workflowNameKey(node.name);
    byName.set(key, [...(byName.get(key) ?? []), node]);
  }
  const issues: WorkflowVariableIssue[] = [];
  for (const node of graph.nodes) {
    let upstream: Set<string> | null = null;
    for (const { template, text } of workflowTemplates(node)) {
      for (const variable of findWorkflowVariables(text)) {
        const matches = byName.get(workflowNameKey(variable.nodeName)) ?? [];
        const issue = (message: string) =>
          issues.push({
            nodeId: node.id,
            template,
            text: variable.text,
            start: variable.start,
            message,
          });
        if (variable.field !== WORKFLOW_OUTPUT_FIELD) {
          if (matches.length) {
            issue(
              looksLikeOutputField(variable.field)
                ? `a node only has an output: write ${workflowOutputVariable(variable.nodeName)}`
                : `a node's fields are read through its output: write ${suggestedVariable(
                    matches[0],
                    [variable.field]
                  )}`
            );
          }
          continue;
        }
        if (!matches.length) {
          issue(`no node is named "${variable.nodeName}"`);
          continue;
        }
        if (matches.length > 1) {
          issue(`more than one node is named "${matches[0].name}"`);
          continue;
        }
        const target = matches[0];
        if (target.id === node.id) {
          issue("a node can't read its own output");
          continue;
        }
        if (target.config.kind === "manual") {
          issue(`"${target.name}" is the trigger, which has no output`);
          continue;
        }
        upstream ??= workflowUpstreamIds(graph, node.id);
        if (!upstream.has(target.id)) {
          issue(`"${target.name}" doesn't run before it: connect it upstream first`);
          continue;
        }
        if (variable.pathError) {
          issue(variable.pathError);
          continue;
        }
        const shape = workflowOutputShape(target.config);
        const misfit = shape ? checkShapePath(shape, variable.path) : null;
        if (misfit) {
          const missing = formatWorkflowPath(variable.path.slice(0, misfit.failsAt + 1));
          issue(
            misfit.suggestion
              ? `"${target.name}" has no ${missing} in its output: write ${workflowOutputVariable(target.name, misfit.suggestion)}`
              : `"${target.name}" has no ${missing} in its output; try ${misfit.keys
                  .map((key) =>
                    formatWorkflowPath([...variable.path.slice(0, misfit.failsAt), key])
                  )
                  .join(", ")}`
          );
        }
      }
    }
  }
  return issues;
}

/**
 * The prompt with every readable `{{X.output}}` replaced by `outputOf(key)`,
 * where `key` is `workflowNameKey(X)`, or by the value its path picks out of
 * that output (`readWorkflowOutputPath`). A variable `outputOf` returns
 * `undefined` for, or whose path can't be parsed, stays as written; a path
 * that leads nowhere fills in as nothing and is reported to `onMissing`.
 * Inserted values are cut at `MAX_WORKFLOW_VARIABLE_CHARS`.
 */
export function renderWorkflowPrompt(
  prompt: string,
  outputOf: (nameKey: string) => string | null | undefined,
  onMissing?: (variable: WorkflowVariable) => void
): string {
  let rendered = "";
  let at = 0;
  for (const variable of findWorkflowVariables(prompt)) {
    if (variable.field !== WORKFLOW_OUTPUT_FIELD || variable.pathError) continue;
    const output = outputOf(workflowNameKey(variable.nodeName));
    if (output === undefined) continue;
    let value = output ?? "";
    if (variable.path.length) {
      const read = readWorkflowOutputPath(output, variable.path);
      if (!read.found) onMissing?.(variable);
      value = read.found ? formatWorkflowValue(read.value) : "";
    }
    rendered += prompt.slice(at, variable.start);
    rendered +=
      value.length > MAX_WORKFLOW_VARIABLE_CHARS
        ? `${value.slice(0, MAX_WORKFLOW_VARIABLE_CHARS)}\n\n[… output cut at ${MAX_WORKFLOW_VARIABLE_CHARS.toLocaleString("en-US")} characters]`
        : value;
    at = variable.end;
  }
  return rendered + prompt.slice(at);
}

/** Lifecycle of a workflow run. */
export type WorkflowRunStatus = "running" | "completed" | "cancelled" | "failed";

/** What started a run: the trigger kind, or `manual` for a Run press. */
export type WorkflowRunTrigger = WorkflowTriggerKind;

/** How a run is started, shared by the engine and the trigger helpers. */
export type WorkflowStartOptions = {
  /** What started it; a Run press always records `manual`. */
  trigger: WorkflowTriggerKind;
  /** The member behind a manual run; null when a trigger started it. */
  userId: string | null;
  /** The trigger node's output (the event payload), serialized. */
  input?: string | null;
  /** How the start reads in the run log, e.g. "webhook call". */
  source: string;
};

/** Lifecycle of one node inside a workflow run. */
export type WorkflowNodeRunStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

/** How a workflow can be started, as the list and editor screens show it. */
export type WorkflowTriggerSummary = {
  kind: WorkflowTriggerKind;
  /** One line: "Every 6 hours", "When a task moves to In review", … */
  description: string;
  /** Schedule: when the next run is due (ISO 8601). Null for other kinds. */
  nextRunAt: string | null;
  webhook: {
    /**
     * Whether a secret exists. The secret itself is only ever returned by the
     * request that creates it; after that only this summary is available.
     */
    configured: boolean;
    /** The first characters of the secret, so links can be told apart. */
    hint: string | null;
    /** ISO 8601, when the current secret was created. */
    createdAt: string | null;
    /** POST here; the secret is the last path segment (or a bearer token). */
    path: string;
  };
};

/** A workflow as the list screens see it (no graph). */
export type WorkflowSummary = {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Whether the workflow is turned on. An inactive workflow's automatic
   * triggers (schedule, webhook, task and session events) start no runs; a
   * member can still press Run.
   */
  active: boolean;
  /** What starts a run. */
  trigger: WorkflowTriggerSummary;
  /** The most recent run, or null when it has never run. */
  lastRun: WorkflowRunSummary | null;
  /**
   * The member the workflow runs as: its agent
   * nodes run their agents, with their model secrets, and the node
   * conversations are theirs. `null` once that account is deleted: the
   * workflow can't run until an admin takes it over.
   */
  executor: WorkflowExecutor | null;
  /**
   * A pending request for another member to take the workflow over, made by
   * an admin with `handoverTo`. `null` when none. The executor stays the
   * current one until that member accepts; the request goes away when they
   * accept or decline it, an admin cancels it with `handoverTo: null`, or
   * someone takes the workflow over.
   */
  handover: WorkflowHandover | null;
};

/** The member a workflow runs as. */
export type WorkflowExecutor = {
  /** A user id. */
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
};

/**
 * A pending handover: an admin asked another member to take a workflow over. The workflow runs as its current executor until
 * that member accepts it themselves, with their agents and model secrets.
 */
export type WorkflowHandover = {
  /** The member asked to take the workflow over. */
  to: WorkflowExecutor;
  /** ISO 8601, when the handover was requested. */
  requestedAt: string;
};

/** A workflow with its graph, as the editor loads it. */
export type WorkflowDetail = WorkflowSummary & {
  graph: WorkflowGraph;
};

/** A workflow run as lists show it. */
export type WorkflowRunSummary = {
  id: string;
  workflowId: string;
  status: WorkflowRunStatus;
  /** What started this run. */
  trigger: WorkflowRunTrigger;
  /** ISO 8601. */
  startedAt: string;
  /** ISO 8601, null while running. */
  finishedAt: string | null;
  /** Set when the run failed. */
  error: string | null;
};

/** One node's execution inside a workflow run. */
export type WorkflowNodeRun = {
  nodeId: string;
  /** Snapshot of the node's name at run time. */
  name: string;
  kind: WorkflowNodeKind;
  status: WorkflowNodeRunStatus;
  /** ISO 8601, null when it hasn't started. */
  startedAt: string | null;
  /** ISO 8601, null while it runs or waits. */
  finishedAt: string | null;
  /** The agent run behind an agent node (the `runs` table); null for the trigger. */
  runId: string | null;
  /** The conversation the agent run writes to; links to `/sessions/:id`. */
  sessionId: string | null;
  /** Snapshot of the selected agent, so the run reads well after deletion. */
  agentId: string | null;
  agentName: string | null;
  /** The prompt the agent received, variables filled in; null until it starts. */
  input: string | null;
  /** The agent's reply, for a completed agent node. */
  output: string | null;
  /** Why the node failed. */
  error: string | null;
};

/** One append-only log line of a workflow run. */
export type WorkflowLogEntry = {
  /** Monotonic per run; pass back as `?afterLog=` to fetch only newer lines. */
  id: number;
  nodeId: string | null;
  level: "info" | "error";
  message: string;
  /** ISO 8601. */
  at: string;
};

/** A run with its nodes and logs, as the run screen loads it. */
export type WorkflowRunDetail = {
  run: WorkflowRunSummary;
  /** The graph the run executes: the workflow as it was when the run started. */
  graph: WorkflowGraph;
  /** Every node of the run, trigger included, in graph order. */
  nodes: WorkflowNodeRun[];
  logs: WorkflowLogEntry[];
};

/**
 * Body of `POST /api/workflows`. Without `graph` the workflow starts empty.
 * The member creating it is its executor.
 */
export type CreateWorkflowRequest = {
  name: string;
  description?: string;
  graph?: WorkflowGraph;
};

/** Body of `PATCH /api/workflows/:id`. */
export type UpdateWorkflowRequest = {
  name?: string;
  description?: string;
  graph?: WorkflowGraph;
  /** Turn the workflow on or off. Pausing clears its pending schedule. */
  active?: boolean;
  /**
   * Take the workflow over: the member making the request becomes its
   * executor, so it runs as them. Only your own id is accepted: nobody makes
   * another member's agents and model secrets run. The agent nodes must name
   * the new executor's agents (send `graph` with them in the same request).
   */
  executorId?: string;
  /**
   * Ask another workspace member to take the workflow over (their user id), or
   * `null` to cancel a pending request. The target must be a workspace member
   * (and not the current executor). The workflow keeps its current executor
   * until that member accepts by sending `executorId` = their own id, with a
   * `graph` naming their agents; only that member may also clear a pending
   * request addressed to them (decline it).
   */
  handoverTo?: string | null;
};

/** `GET /api/workflows`. */
export type WorkflowsResponse = { workflows: WorkflowSummary[] };
/** `GET/POST /api/workflows` and `GET/PATCH /api/workflows/:id`. */
export type WorkflowResponse = { workflow: WorkflowDetail };
/** `POST /api/workflows/:id/runs` and `POST .../runs/:runId/cancel`. */
export type WorkflowRunStartResponse = { run: WorkflowRunSummary };
/** `GET /api/workflows/:id/runs`. */
export type WorkflowRunsResponse = { runs: WorkflowRunSummary[] };
/** `GET /api/workflows/:id/runs/:runId` (`?afterLog=` returns only newer logs). */
export type WorkflowRunResponse = { run: WorkflowRunDetail };

/** `POST /api/workflows/:id/webhook`: a freshly created secret, shown only once. */
export type WorkflowWebhookSecret = {
  secret: string;
  /** The secret's first characters, for the "configured" state. */
  hint: string;
  /** ISO 8601. */
  createdAt: string;
  /** POST here, with the secret as the last path segment. */
  path: string;
};

/** `POST /api/workflows/:id/webhook`. */
export type WorkflowWebhookSecretResponse = { webhook: WorkflowWebhookSecret };

/** `POST /api/hooks/workflows/:id/:secret`: the run the call started. */
export type WorkflowWebhookResponse = { run: WorkflowRunSummary };
