// The node-graph canvas both workflow screens draw: the editor (drag, wire,
// add and delete nodes) and the run screen (the same graph, read-only, with
// each node's live status). Built on React Flow; nodes, edges and controls
// are our own components so the canvas looks like the rest of the app.
import "@xyflow/react/dist/style.css";

import {
  Background,
  BackgroundVariant,
  BaseEdge,
  type EdgeProps,
  EdgeLabelRenderer,
  getBezierPath,
  Handle,
  MarkerType,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  type ReactFlowProps,
  useReactFlow,
} from "@xyflow/react";
import {
  BellIcon,
  BotIcon,
  ClockIcon,
  ListChecksIcon,
  MaximizeIcon,
  MessagesSquareIcon,
  MinusIcon,
  PlusIcon,
  SendIcon,
  TriangleAlertIcon,
  WebhookIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { createContext, type ReactNode, useContext, useMemo } from "react";

import { cn } from "@/lib/utils";
import {
  findWorkflowVariables,
  formatWorkflowPath,
  type WorkflowNodeRun,
  type WorkflowNodeRunStatus,
  type WorkflowOutputType,
  type WorkflowTriggerKind,
} from "@apex/protocol/workflows";

import { formatDuration, NODE_STATUS_META } from "../shared";
import { type FlowEdge, type FlowNode, NODE_WIDTH, OUTPUT_NODE_TYPE } from "./model";

/** How each trigger kind reads on its card. */
export const TRIGGER_META: Record<
  WorkflowTriggerKind,
  { label: string; icon: typeof ZapIcon }
> = {
  manual: { label: "Manual trigger", icon: ZapIcon },
  schedule: { label: "Schedule trigger", icon: ClockIcon },
  webhook: { label: "Webhook trigger", icon: WebhookIcon },
  task_event: { label: "Task event trigger", icon: ListChecksIcon },
  session_event: { label: "Session event trigger", icon: MessagesSquareIcon },
};

/** How each output type reads on its card. */
export const OUTPUT_META: Record<
  WorkflowOutputType,
  { label: string; icon: typeof ZapIcon }
> = {
  notification: { label: "Notification", icon: BellIcon },
  webhook: { label: "Webhook call", icon: SendIcon },
};

/** What a card shows beyond its own data; computed by the screen. */
export type CanvasNodeState = {
  /** Edit mode: the selected agent's name; null when none is picked or it is gone. */
  agentName?: string | null;
  /** Edit mode: what starts the run, for a trigger card ("Every 6 hours", …). */
  triggerLabel?: string;
  /** Edit mode: what an output card delivers ("POST https://…", …). */
  outputLabel?: string;
  /** Edit mode: what keeps the node from saving or running, most important first. */
  problems?: string[];
  /** Run mode: the node's execution. */
  run?: WorkflowNodeRun;
};

type CanvasContextValue = {
  mode: "edit" | "run";
  nodeState: Map<string, CanvasNodeState>;
  /** Edit mode: add an agent node wired after this one. */
  onAddAfter?: (nodeId: string) => void;
  /** Edit mode: remove one edge. */
  onDeleteEdge?: (edgeId: string) => void;
  /** Run mode: the clock running nodes count their time with. */
  now: number | null;
};

const CanvasContext = createContext<CanvasContextValue>({
  mode: "edit",
  nodeState: new Map(),
  now: null,
});

/** Split a prompt into text and `{{…}}` variable chips for the card preview. */
function PromptPreview({ prompt }: { prompt: string }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const variable of findWorkflowVariables(prompt)) {
    if (variable.start > at) parts.push(prompt.slice(at, variable.start));
    parts.push(
      <span
        className="rounded bg-violet-500/15 px-1 py-px font-mono text-[10px] text-violet-700 dark:text-violet-300"
        key={variable.start}
      >
        {variable.nodeName}.{variable.field}
        {variable.path.length ? formatWorkflowPath(variable.path) : variable.pathText}
      </span>
    );
    at = variable.end;
  }
  if (at < prompt.length) parts.push(prompt.slice(at));
  return <>{parts}</>;
}

const RUN_FRAME: Record<WorkflowNodeRunStatus, string> = {
  pending: "border-dashed opacity-70",
  running:
    "border-sky-500/70 shadow-[0_0_0_4px] shadow-sky-500/15 dark:border-sky-400/70",
  completed: "border-emerald-500/50",
  failed: "border-destructive/70 shadow-[0_0_0_4px] shadow-destructive/10",
  cancelled: "opacity-60",
};

function NodeCard({ id, kind, data, selected }: {
  id: string;
  kind: "trigger" | "agent" | "output";
  data: FlowNode["data"];
  selected: boolean;
}) {
  const { mode, nodeState, onAddAfter, now } = useContext(CanvasContext);
  const state = nodeState.get(id);
  const run = state?.run;
  const trigger = kind === "trigger";
  const output = kind === "output";
  const triggerMeta = TRIGGER_META[data.triggerKind];
  const outputMeta = OUTPUT_META[data.outputType];
  const Icon = trigger ? triggerMeta.icon : output ? outputMeta.icon : BotIcon;
  const problems = mode === "edit" ? (state?.problems ?? []) : [];
  const preview = output
    ? (data.outputType === "notification" ? data.notificationBody : data.webhookBody).trim()
    : data.prompt.trim();
  const status = run ? NODE_STATUS_META[run.status] : null;
  const subtitle = trigger
    ? mode === "run"
      ? triggerMeta.label
      : (state?.triggerLabel ?? triggerMeta.label)
    : output
      ? (state?.outputLabel ?? outputMeta.label)
      : mode === "run"
        ? (run?.agentName ?? "Agent")
        : (state?.agentName ?? (data.agentId ? "Missing agent" : "No agent selected"));

  const started = run?.startedAt ? Date.parse(run.startedAt) : null;
  const finished = run?.finishedAt ? Date.parse(run.finishedAt) : null;
  const duration =
    started === null
      ? null
      : finished !== null
        ? formatDuration(finished - started)
        : now !== null
          ? formatDuration(now - started)
          : null;

  return (
    <div className="group/node relative" style={{ width: NODE_WIDTH }}>
      {!trigger && (
        <Handle className="workflow-handle" position={Position.Left} type="target" />
      )}
      <div
        className={cn(
          "relative overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm transition-[box-shadow,border-color,opacity] duration-200",
          mode === "edit" && "group-hover/node:border-foreground/25",
          run && RUN_FRAME[run.status],
          selected && "border-foreground/50 shadow-[0_0_0_4px] shadow-foreground/10 opacity-100"
        )}
      >
        {run?.status === "running" && (
          <span aria-hidden className="workflow-progress absolute inset-x-0 top-0 h-0.5" />
        )}
        <div className="flex items-start gap-3 p-3">
          <span
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset",
              trigger
                ? "bg-amber-500/15 text-amber-600 ring-amber-500/25 dark:text-amber-400"
                : output
                  ? "bg-sky-500/15 text-sky-600 ring-sky-500/25 dark:text-sky-400"
                  : "bg-violet-500/15 text-violet-600 ring-violet-500/25 dark:text-violet-400"
            )}
          >
            <Icon className="size-4.5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-medium text-[10px] text-muted-foreground uppercase tracking-wider">
              {trigger ? triggerMeta.label : output ? "Output" : "Agent"}
            </p>
            <p className="truncate font-medium text-sm leading-5">
              {data.name.trim() || "Untitled node"}
            </p>
            <p
              className={cn(
                "truncate text-xs",
                mode === "edit" && !trigger && !output && !state?.agentName
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-muted-foreground"
              )}
            >
              {subtitle}
            </p>
          </div>
          {status && (
            <span
              className={cn("mt-0.5 shrink-0 [&>svg]:size-4", status.className)}
              title={status.label}
            >
              {status.icon}
            </span>
          )}
        </div>

        {!trigger && preview && (
          <div className="border-t px-3 py-2">
            <p className="line-clamp-2 break-words text-muted-foreground text-xs leading-relaxed">
              <PromptPreview prompt={preview} />
            </p>
          </div>
        )}

        {problems.length > 0 && (
          <p className="flex items-center gap-1.5 border-t bg-amber-500/5 px-3 py-1.5 text-[11px] text-amber-700 dark:text-amber-400">
            <TriangleAlertIcon className="size-3 shrink-0" />
            <span className="truncate">{problems[0]}</span>
            {problems.length > 1 && (
              <span className="ml-auto shrink-0 tabular-nums opacity-80">
                +{problems.length - 1}
              </span>
            )}
          </p>
        )}

        {run && (
          <div className="flex items-center gap-2 border-t px-3 py-1.5 text-[11px]">
            <span className={cn("font-medium", status?.className)}>{status?.label}</span>
            {run.error && (
              <span className="min-w-0 truncate text-destructive" title={run.error}>
                · {run.error}
              </span>
            )}
            {duration && (
              <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                {duration}
              </span>
            )}
          </div>
        )}
      </div>
      <Handle className="workflow-handle" position={Position.Right} type="source" />
      {onAddAfter && (
        <button
          aria-label={`Add a node after ${data.name}`}
          className={cn(
            "nodrag nopan absolute top-1/2 -right-12 flex size-6 -translate-y-1/2 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-sm transition-[opacity,color,border-color] hover:border-foreground/40 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
            "before:absolute before:top-1/2 before:right-full before:h-px before:w-5 before:bg-border",
            selected ? "opacity-100" : "opacity-0 group-hover/node:opacity-100"
          )}
          onClick={(event) => {
            event.stopPropagation();
            onAddAfter(id);
          }}
          title="Add an agent after this node"
          type="button"
        >
          <PlusIcon className="size-3.5" />
        </button>
      )}
    </div>
  );
}

function TriggerNode({ id, data, selected }: NodeProps<FlowNode>) {
  return <NodeCard data={data} id={id} kind="trigger" selected={!!selected} />;
}

function AgentNode({ id, data, selected }: NodeProps<FlowNode>) {
  return <NodeCard data={data} id={id} kind="agent" selected={!!selected} />;
}

function OutputNode({ id, data, selected }: NodeProps<FlowNode>) {
  return <NodeCard data={data} id={id} kind="output" selected={!!selected} />;
}

/** How an edge reads on the run screen. */
type EdgeLook = "idle" | "active" | "done";

function edgeLook(source?: WorkflowNodeRun, target?: WorkflowNodeRun): EdgeLook {
  if (source?.status !== "completed") return "idle";
  if (target?.status === "running") return "active";
  if (target && target.status !== "pending" && target.status !== "cancelled") return "done";
  return "idle";
}

function WorkflowEdge({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  selected,
  markerEnd,
}: EdgeProps<FlowEdge>) {
  const { mode, nodeState, onDeleteEdge } = useContext(CanvasContext);
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    curvature: 0.35,
  });
  const look =
    mode === "run" ? edgeLook(nodeState.get(source)?.run, nodeState.get(target)?.run) : "idle";

  return (
    <>
      <BaseEdge
        className={cn("workflow-edge", `workflow-edge-${look}`)}
        interactionWidth={24}
        markerEnd={markerEnd}
        path={path}
      />
      {look === "active" && (
        <circle className="fill-sky-400" r={3.5}>
          <animateMotion dur="1.4s" path={path} repeatCount="indefinite" />
        </circle>
      )}
      {mode === "edit" && onDeleteEdge && selected && (
        <EdgeLabelRenderer>
          <button
            aria-label="Remove this connection"
            className="nodrag nopan pointer-events-auto absolute flex size-6 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-sm hover:border-destructive/50 hover:text-destructive"
            onClick={() => onDeleteEdge(id)}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
            title="Remove connection"
            type="button"
          >
            <XIcon className="size-3.5" />
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

/** How "fit" frames the graph. React Flow reads a number padding as pixels. */
export const FIT_VIEW = { padding: 56, maxZoom: 1 } as const;

const nodeTypes = {
  trigger: TriggerNode,
  agent: AgentNode,
  [OUTPUT_NODE_TYPE]: OutputNode,
};
const edgeTypes = { workflow: WorkflowEdge };

/** Zoom in, out and fit, styled like the app's buttons. */
function ZoomControls() {
  const flow = useReactFlow();
  const button =
    "flex size-8 items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 [&_svg]:size-4";
  return (
    <Panel
      className="m-3! flex flex-col divide-y overflow-hidden rounded-lg border bg-card shadow-sm"
      position="bottom-left"
    >
      <button aria-label="Zoom in" className={button} onClick={() => flow.zoomIn()} title="Zoom in" type="button">
        <PlusIcon />
      </button>
      <button aria-label="Zoom out" className={button} onClick={() => flow.zoomOut()} title="Zoom out" type="button">
        <MinusIcon />
      </button>
      <button
        aria-label="Fit the graph"
        className={button}
        onClick={() => flow.fitView({ ...FIT_VIEW, duration: 300 })}
        title="Fit the graph"
        type="button"
      >
        <MaximizeIcon />
      </button>
    </Panel>
  );
}

export type WorkflowCanvasProps = Pick<
  ReactFlowProps<FlowNode, FlowEdge>,
  | "nodes"
  | "edges"
  | "onNodesChange"
  | "onEdgesChange"
  | "onConnect"
  | "onConnectEnd"
  | "isValidConnection"
  | "onNodeClick"
  | "onPaneClick"
  | "onNodesDelete"
  | "onEdgesDelete"
> & {
  mode: "edit" | "run";
  nodeState: Map<string, CanvasNodeState>;
  onAddAfter?: (nodeId: string) => void;
  onDeleteEdge?: (edgeId: string) => void;
  now?: number | null;
  /** Extra panels (toolbars, hints) drawn over the canvas. */
  children?: ReactNode;
  className?: string;
};

export function WorkflowCanvas({
  mode,
  nodeState,
  onAddAfter,
  onDeleteEdge,
  now = null,
  children,
  className,
  ...flow
}: WorkflowCanvasProps) {
  const context = useMemo(
    () => ({ mode, nodeState, onAddAfter, onDeleteEdge, now }),
    [mode, nodeState, onAddAfter, onDeleteEdge, now]
  );
  const editing = mode === "edit";
  return (
    <CanvasContext.Provider value={context}>
      <ReactFlow<FlowNode, FlowEdge>
        className={cn("workflow-canvas", className)}
        defaultEdgeOptions={{
          type: "workflow",
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 14,
            height: 14,
            color: "var(--workflow-edge-color)",
          },
        }}
        deleteKeyCode={editing ? ["Backspace", "Delete"] : null}
        edgeTypes={edgeTypes}
        edgesFocusable={editing}
        elementsSelectable
        fitView
        fitViewOptions={FIT_VIEW}
        maxZoom={1.75}
        minZoom={0.25}
        nodeTypes={nodeTypes}
        nodesConnectable={editing}
        nodesDraggable={editing}
        snapGrid={[8, 8]}
        snapToGrid
        {...flow}
      >
        <Background
          color="var(--workflow-dot-color)"
          gap={20}
          size={1.3}
          variant={BackgroundVariant.Dots}
        />
        <ZoomControls />
        {children}
      </ReactFlow>
    </CanvasContext.Provider>
  );
}
