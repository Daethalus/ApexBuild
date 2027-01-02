// The editor's model of a workflow graph: React Flow nodes and edges, and the
// conversions to and from the stored `WorkflowGraph`. Positions live on the
// nodes; graphs saved before the canvas existed have none and are laid out
// with `layoutGraph` when they load.
import type { Edge, Node, XYPosition } from "@xyflow/react";

import type { TaskPriority, TaskStatus } from "@apex/protocol/tasks";
import {
  DEFAULT_SCHEDULE_OVERLAP,
  findWorkflowVariables,
  readWorkflowOutputPath,
  type WorkflowGraph,
  type WorkflowNodeConfig,
  type WorkflowOutputConfig,
  type WorkflowOutputType,
  type WorkflowOutputWebhookMethod,
  type WorkflowScheduleOverlap,
  type WorkflowSessionEventKind,
  type WorkflowSessionRunOutcome,
  type WorkflowTaskEventKind,
  type WorkflowTriggerConfig,
  type WorkflowTriggerKind,
  WORKFLOW_OUTPUT_DEFAULT_NAMES,
  WORKFLOW_OUTPUT_FIELD,
  WORKFLOW_TRIGGER_DEFAULT_NAMES,
  workflowNameKey,
  workflowOutputPaths,
  workflowOutputVariable,
  workflowSamplePaths,
} from "@apex/protocol/workflows";

/** Canvas width of every node card; the layout spaces columns with it. */
export const NODE_WIDTH = 272;
/** A typical card height, for the layout's rows. */
export const NODE_HEIGHT = 116;
const COLUMN_GAP = 104;
const ROW_GAP = 44;

/** What the trigger panel edits for a `task_event` trigger. */
export type TaskEventForm = {
  on: WorkflowTaskEventKind;
  /** `status_changed`: the status to watch for, "" for any. */
  toStatus: TaskStatus | "";
  /** `comment_added`: who wrote the comment. */
  commentBy: "any" | "user" | "agent";
  /** `assigned`: the member it must be assigned to (a user id), "" for any. */
  toUserId: string;
  /** `priority_changed`: the priority to watch for, "" for any. */
  toPriority: TaskPriority | "";
  /** `label_added`: the label to watch for, "" for any. */
  labelId: string;
};

/** A fresh task-event filter: the most common automation. */
export const DEFAULT_TASK_EVENT: TaskEventForm = {
  on: "completed",
  toStatus: "in_review",
  commentBy: "any",
  toUserId: "",
  toPriority: "",
  labelId: "",
};

/** What the trigger panel edits for a `session_event` trigger. */
export type SessionEventForm = {
  on: WorkflowSessionEventKind;
  /** `run_finished`: the outcome to watch for, "" for any. */
  runOutcome: WorkflowSessionRunOutcome | "";
};

/** A fresh session-event filter: a run finishing is the common automation. */
export const DEFAULT_SESSION_EVENT: SessionEventForm = { on: "run_finished", runOutcome: "" };

/** The output fields an output node of `type` starts with. */
export const emptyOutputData = (
  type: WorkflowOutputType
): Pick<
  FlowNodeData,
  "outputType" | "notificationTitle" | "notificationBody" | "webhookUrl" | "webhookApiKey" | "webhookMethod" | "webhookBody"
> => ({
  outputType: type,
  notificationTitle: "",
  notificationBody: "",
  webhookUrl: "",
  webhookApiKey: "",
  webhookMethod: "POST",
  webhookBody: "",
});

/**
 * The fields every node carries at their defaults: trigger fields for
 * non-triggers and output fields for non-outputs, kept around but only
 * edited by the panel of the node's own kind.
 */
export const FLOW_NODE_BASE_DEFAULTS = {
  agentId: "",
  prompt: "",
  triggerKind: "manual" as const,
  scheduleEveryMinutes: 60,
  scheduleStartAt: "",
  scheduleOverlap: DEFAULT_SCHEDULE_OVERLAP,
  taskEvent: DEFAULT_TASK_EVENT,
  sessionEvent: DEFAULT_SESSION_EVENT,
  ...emptyOutputData("notification"),
};

/** What a node card edits; the agent and prompt are empty until picked. */
export type FlowNodeData = {
  name: string;
  /** Agent nodes: the selected agent, "" until one is picked. */
  agentId: string;
  /** Agent nodes: what the node asks the agent. */
  prompt: string;
  /** Trigger nodes: what starts the run. */
  triggerKind: WorkflowTriggerKind;
  /** Schedule trigger: the interval in minutes. */
  scheduleEveryMinutes: number;
  /** Schedule trigger: a `datetime-local` value the interval is anchored to, "" for now. */
  scheduleStartAt: string;
  /** Schedule trigger: what happens when a run is due while another is still going. */
  scheduleOverlap: WorkflowScheduleOverlap;
  /** Task event trigger: which change fires it. */
  taskEvent: TaskEventForm;
  /** Session event trigger: which change fires it. */
  sessionEvent: SessionEventForm;
  /** Output nodes: which delivery the node makes. */
  outputType: WorkflowOutputType;
  /** Output notification: the inbox item's title. */
  notificationTitle: string;
  /** Output notification: the inbox item's body, "" for none. */
  notificationBody: string;
  /** Output webhook: the URL called. */
  webhookUrl: string;
  /** Output webhook: the API key sent as a Bearer token, "" for none. */
  webhookApiKey: string;
  /** Output webhook: the request method. */
  webhookMethod: WorkflowOutputWebhookMethod;
  /** Output webhook: the request body template, "" for none. */
  webhookBody: string;
};

/**
 * React Flow reserves the node type name "output" for its built-in node, whose
 * default card style would draw a box behind our own output card. The type is
 * therefore "workflow-output"; the stored config still calls it an output.
 */
export const OUTPUT_NODE_TYPE = "workflow-output" as const;

export type FlowNodeKind = "trigger" | "agent" | typeof OUTPUT_NODE_TYPE;
export type FlowNode = Node<FlowNodeData, FlowNodeKind>;
export type FlowEdge = Edge<Record<string, never>, "workflow">;

export const edgeId = (from: string, to: string) => `${from}->${to}`;

export const toFlowEdge = (from: string, to: string): FlowEdge => ({
  id: edgeId(from, to),
  source: from,
  target: to,
  type: "workflow",
});

/** React Flow nodes and edges for a stored graph, laid out if any node has no position. */
export function toFlow(graph: WorkflowGraph): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const edges = graph.edges.map(({ from, to }) => toFlowEdge(from, to));
  const placed = graph.nodes.every((node) => node.position);
  const layout = placed ? null : layoutGraph(graph.nodes.map((node) => node.id), graph.edges);
  const nodes = graph.nodes.map((node): FlowNode => {
    const position = node.position ?? layout?.get(node.id) ?? { x: 0, y: 0 };
    const empty = { agentId: "", prompt: "" };
    if (node.config.kind === "agent") {
      return {
        id: node.id,
        type: "agent",
        position,
        data: {
          ...FLOW_NODE_BASE_DEFAULTS,
          name: node.name,
          agentId: node.config.agentId,
          prompt: node.config.prompt,
        },
      };
    }
    if (node.config.kind === "output") {
      return {
        id: node.id,
        type: OUTPUT_NODE_TYPE,
        position,
        data: {
          name: node.name,
          ...empty,
          ...FLOW_NODE_BASE_DEFAULTS,
          ...emptyOutputData(node.config.type),
          ...(node.config.type === "notification"
            ? { notificationTitle: node.config.title, notificationBody: node.config.body }
            : {
                webhookUrl: node.config.url,
                webhookApiKey: node.config.apiKey,
                webhookMethod: node.config.method,
                webhookBody: node.config.body,
              }),
        },
      };
    }
    const config = node.config;
    return {
      id: node.id,
      type: "trigger",
      position,
      deletable: false,
      data: {
        name: node.name,
        ...empty,
        triggerKind: config.kind,
        scheduleEveryMinutes: config.kind === "schedule" ? config.everyMinutes : 60,
        scheduleStartAt:
          config.kind === "schedule" && config.startAt ? toDateTimeLocal(config.startAt) : "",
        scheduleOverlap:
          (config.kind === "schedule" && config.overlap) || DEFAULT_SCHEDULE_OVERLAP,
        taskEvent:
          config.kind === "task_event"
            ? {
                on: config.on,
                toStatus: config.on === "status_changed" ? (config.to ?? "") : "in_review",
                commentBy: config.on === "comment_added" ? config.by : "any",
                toUserId: config.on === "assigned" ? (config.toUserId ?? "") : "",
                toPriority:
                  config.on === "priority_changed" ? (config.to ?? "") : "",
                labelId: config.on === "label_added" ? (config.labelId ?? "") : "",
              }
            : DEFAULT_TASK_EVENT,
        sessionEvent:
          config.kind === "session_event"
            ? {
                on: config.on,
                runOutcome: config.on === "run_finished" ? (config.to ?? "") : "",
              }
            : DEFAULT_SESSION_EVENT,
        ...emptyOutputData("notification"),
      },
    };
  });
  return { nodes, edges };
}

/** The stored trigger config a trigger card edits (unvalidated: saving checks it). */
export function triggerConfigOfData(data: FlowNodeData): WorkflowTriggerConfig {
  switch (data.triggerKind) {
    case "schedule": {
      const everyMinutes = Math.round(Number(data.scheduleEveryMinutes));
      const started = data.scheduleStartAt ? new Date(data.scheduleStartAt) : null;
      return {
        kind: "schedule",
        everyMinutes: Number.isFinite(everyMinutes) ? everyMinutes : 0,
        ...(started && !Number.isNaN(started.getTime())
          ? { startAt: started.toISOString() }
          : {}),
        overlap: data.scheduleOverlap,
      };
    }
    case "webhook":
      return { kind: "webhook" };
    case "task_event": {
      const event = data.taskEvent;
      switch (event.on) {
        case "created":
        case "completed":
        case "reopened":
          return { kind: "task_event", on: event.on };
        case "status_changed":
          return { kind: "task_event", on: event.on, to: event.toStatus || null };
        case "comment_added":
          return { kind: "task_event", on: event.on, by: event.commentBy };
        case "assigned":
          return { kind: "task_event", on: event.on, toUserId: event.toUserId || null };
        case "priority_changed":
          return { kind: "task_event", on: event.on, to: event.toPriority || null };
        case "label_added":
          return { kind: "task_event", on: event.on, labelId: event.labelId || null };
      }
    }
    case "session_event": {
      const event = data.sessionEvent;
      switch (event.on) {
        case "created":
        case "prompt_sent":
        case "archived":
        case "unarchived":
        case "deleted":
          return { kind: "session_event", on: event.on };
        case "run_finished":
          return { kind: "session_event", on: event.on, to: event.runOutcome || null };
      }
    }
    // both event triggers fall through: an unknown event saves as "created"
    // and gets fixed by the picker
    case "manual":
    default:
      return { kind: "manual" };
  }
}

/** The stored output config an output card edits (unvalidated: saving checks it). */
export function outputConfigOfData(data: FlowNodeData): WorkflowOutputConfig {
  switch (data.outputType) {
    case "notification":
      return {
        kind: "output",
        type: "notification",
        title: data.notificationTitle,
        body: data.notificationBody,
      };
    case "webhook":
      return {
        kind: "output",
        type: "webhook",
        url: data.webhookUrl,
        method: data.webhookMethod,
        apiKey: data.webhookApiKey,
        body: data.webhookBody,
      };
  }
}

/** The stored graph for the editor's nodes and edges (it may not validate yet). */
export function toWorkflowGraph(nodes: FlowNode[], edges: FlowEdge[]): WorkflowGraph {
  return {
    nodes: nodes.map((node) => {
      const position = { x: Math.round(node.position.x), y: Math.round(node.position.y) };
      if (node.type === "trigger") {
        return {
          id: node.id,
          name: node.data.name,
          config: triggerConfigOfData(node.data),
          position,
        };
      }
      if (node.type === OUTPUT_NODE_TYPE) {
        return {
          id: node.id,
          name: node.data.name,
          config: outputConfigOfData(node.data),
          position,
        };
      }
      return {
        id: node.id,
        name: node.data.name,
        config: { kind: "agent" as const, agentId: node.data.agentId, prompt: node.data.prompt },
        position,
      };
    }),
    edges: edges.map((edge) => ({ from: edge.source, to: edge.target })),
  };
}

/** An ISO instant as a `datetime-local` value in the viewer's timezone. */
export function toDateTimeLocal(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The default name for a trigger kind, used when the old name was a default too. */
export const defaultTriggerName = (kind: WorkflowTriggerKind) => WORKFLOW_TRIGGER_DEFAULT_NAMES[kind];

/** Whether `name` is any trigger's default name. */
export const isDefaultTriggerName = (name: string): boolean => {
  const key = workflowNameKey(name);
  return Object.values(WORKFLOW_TRIGGER_DEFAULT_NAMES).some(
    (candidate) => workflowNameKey(candidate) === key
  );
};

/** The default name for an output type, used when the old name was a default too. */
export const defaultOutputName = (type: WorkflowOutputType) =>
  WORKFLOW_OUTPUT_DEFAULT_NAMES[type];

/** Whether `name` is any output node's default name. */
export const isDefaultOutputName = (name: string): boolean => {
  const key = workflowNameKey(name);
  return Object.values(WORKFLOW_OUTPUT_DEFAULT_NAMES).some(
    (candidate) => workflowNameKey(candidate) === key
  );
};

/** Stable across renders and key orders, so an untouched graph reads as clean. */
export const graphKey = (graph: WorkflowGraph) =>
  JSON.stringify({
    nodes: graph.nodes.map((node) => [
      node.id,
      node.name,
      node.config,
      node.position ? [node.position.x, node.position.y] : null,
    ]),
    edges: graph.edges.map(({ from, to }) => [from, to]),
  });

/**
 * Left-to-right layers: a node sits one column after its furthest
 * predecessor (nodes nothing leads to, other than the trigger, start in
 * column 1). Within a column each node aims for the average height of its
 * predecessors, so chains stay straight and a join sits between its
 * branches; nodes that would overlap are pushed apart, and the column is
 * shifted back so it stays centred on where its nodes wanted to be.
 */
export function layoutGraph(
  ids: string[],
  edges: { from: string; to: string }[],
  rootId: string = ids[0]
): Map<string, XYPosition> {
  const known = new Set(ids);
  const incoming = new Map<string, string[]>(ids.map((id) => [id, []]));
  const outgoing = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const { from, to } of edges) {
    if (!known.has(from) || !known.has(to)) continue;
    incoming.get(to)!.push(from);
    outgoing.get(from)!.push(to);
  }

  // Longest path from the roots, in topological order (Kahn).
  const layer = new Map<string, number>();
  const pending = new Map(ids.map((id) => [id, incoming.get(id)!.length]));
  const queue = ids.filter((id) => pending.get(id) === 0);
  for (const id of queue) layer.set(id, id === rootId ? 0 : 1);
  while (queue.length) {
    const id = queue.shift()!;
    for (const next of outgoing.get(id)!) {
      layer.set(next, Math.max(layer.get(next) ?? 0, layer.get(id)! + 1));
      pending.set(next, pending.get(next)! - 1);
      if (pending.get(next) === 0) queue.push(next);
    }
  }
  // A cycle can't be saved, but the layout must not lose its nodes.
  for (const id of ids) if (!layer.has(id)) layer.set(id, 1);

  const columns: string[][] = [];
  for (const id of ids) (columns[layer.get(id)!] ??= []).push(id);
  const step = NODE_HEIGHT + ROW_GAP;
  const y = new Map<string, number>();
  for (const column of columns) {
    if (!column) continue;
    const wanted = new Map(
      column.map((id) => {
        const from = incoming.get(id)!.filter((pred) => y.has(pred));
        const mean = from.length ? from.reduce((sum, pred) => sum + y.get(pred)!, 0) / from.length : 0;
        return [id, mean] as const;
      })
    );
    const order = [...column].sort((a, b) => wanted.get(a)! - wanted.get(b)!);
    const placed: number[] = [];
    order.forEach((id, i) => {
      placed.push(i ? Math.max(wanted.get(id)!, placed[i - 1] + step) : wanted.get(id)!);
    });
    const shift = order.reduce((sum, id, i) => sum + wanted.get(id)! - placed[i], 0) / order.length;
    order.forEach((id, i) => y.set(id, placed[i] + shift));
  }

  const positions = new Map<string, XYPosition>();
  columns.forEach((column, index) => {
    for (const id of column ?? []) {
      positions.set(id, { x: index * (NODE_WIDTH + COLUMN_GAP), y: Math.round(y.get(id)!) });
    }
  });
  return positions;
}

/** Whether `to` can reach `from`, i.e. whether `from → to` would close a loop. */
export function wouldLoop(edges: { source: string; target: string }[], from: string, to: string) {
  if (from === to) return true;
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target]);
  }
  const seen = new Set<string>();
  const stack = [to];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === from) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(outgoing.get(id) ?? []));
  }
  return false;
}

/** The nodes the trigger reaches; the rest won't run until they're wired in. */
export function reachableIds(nodes: FlowNode[], edges: FlowEdge[]): Set<string> {
  const trigger = nodes.find((node) => node.type === "trigger");
  const seen = new Set<string>();
  if (!trigger) return seen;
  const stack = [trigger.id];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const edge of edges) if (edge.source === id) stack.push(edge.target);
  }
  return seen;
}

/** A node name no other node uses: `base`, then `base 2`, `base 3`… */
export function uniqueName(base: string, nodes: FlowNode[], exceptId?: string) {
  const taken = new Set(
    nodes.filter((node) => node.id !== exceptId).map((node) => workflowNameKey(node.data.name))
  );
  const clean = base.trim() || "Agent";
  if (!taken.has(workflowNameKey(clean))) return clean;
  for (let n = 2; ; n++) {
    const candidate = `${clean} ${n}`;
    if (!taken.has(workflowNameKey(candidate))) return candidate;
  }
}

export const firstFreeNodeId = (nodes: FlowNode[]) => {
  const used = new Set(nodes.map((node) => node.id));
  let index = 1;
  while (used.has(`n${index}`)) index++;
  return `n${index}`;
};

/**
 * Point every `{{oldName.output}}` (with or without a path after it) at
 * `newName` after a rename, so the prompts and output templates that read a
 * node keep reading it, the same value of it. Only done when `oldName` named
 * that one node, and never towards an empty name.
 */
export function renameVariables(
  nodes: FlowNode[],
  renamedId: string,
  oldName: string,
  newName: string
): FlowNode[] {
  const oldKey = workflowNameKey(oldName);
  if (!oldKey || !newName.trim() || oldName === newName) return nodes;
  const owners = nodes.filter(
    (node) => node.id !== renamedId && workflowNameKey(node.data.name) === oldKey
  );
  if (owners.length) return nodes; // Another node still answers to the old name.
  /** The text with every `{{oldKey.output…}}` renamed; unchanged when it has none. */
  const rewrite = (text: string): string => {
    let next = "";
    let at = 0;
    for (const variable of findWorkflowVariables(text)) {
      if (variable.field !== WORKFLOW_OUTPUT_FIELD) continue;
      if (workflowNameKey(variable.nodeName) !== oldKey) continue;
      next += text.slice(at, variable.start) + workflowOutputVariable(newName, variable.pathText);
      at = variable.end;
    }
    return at ? next + text.slice(at) : text;
  };
  return nodes.map((node) => {
    if (node.type === "trigger") return node;
    if (node.type === "agent") {
      const prompt = rewrite(node.data.prompt);
      return prompt === node.data.prompt ? node : { ...node, data: { ...node.data, prompt } };
    }
    if (node.data.outputType === "notification") {
      const title = rewrite(node.data.notificationTitle);
      const body = rewrite(node.data.notificationBody);
      return title === node.data.notificationTitle && body === node.data.notificationBody
        ? node
        : { ...node, data: { ...node.data, notificationTitle: title, notificationBody: body } };
    }
    const body = rewrite(node.data.webhookBody);
    return body === node.data.webhookBody
      ? node
      : { ...node, data: { ...node.data, webhookBody: body } };
  });
}

/**
 * The paths into a node's output a prompt editor offers after `.output`: the
 * ones its known shape has (a trigger's payload, an output node's result),
 * then the ones its output from an earlier run had (`sample`) — that is how
 * a webhook body's own fields show up once the hook has been called. A sample
 * from before the node changed kind (a webhook payload on what is now a
 * schedule) is ignored.
 */
export function outputPathsOf(node: FlowNode, sample?: string | null): string[] {
  let config: WorkflowNodeConfig | null = null;
  let sampleFits = true;
  if (node.type === "trigger") {
    config = triggerConfigOfData(node.data);
    sampleFits = sampleField(sample, "trigger") === config.kind;
  } else if (node.type === OUTPUT_NODE_TYPE) {
    config = outputConfigOfData(node.data);
    sampleFits = sampleField(sample, "type") === config.type;
  }
  const paths = config ? workflowOutputPaths(config) : [];
  if (sample && sampleFits) paths.push(...workflowSamplePaths(sample));
  return [...new Set(paths)];
}

/** A top-level text field of a sample output, or null. */
function sampleField(sample: string | null | undefined, key: string): string | null {
  if (!sample) return null;
  const read = readWorkflowOutputPath(sample, [key]);
  return read.found && typeof read.value === "string" ? read.value : null;
}
