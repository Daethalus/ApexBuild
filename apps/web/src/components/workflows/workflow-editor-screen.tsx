import {
  type Connection,
  type FinalConnectionState,
  Panel,
  ReactFlowProvider,
  useReactFlow,
  type XYPosition,
} from "@xyflow/react";
import {
  BellIcon,
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  HistoryIcon,
  LayoutGridIcon,
  MousePointerClickIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SaveIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UserRoundIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { ApiError } from "@/lib/api-client";
import { agentsApi } from "@/lib/agents/client";
import { cn } from "@/lib/utils";
import { isWorkspaceAdmin, type WorkspaceMember } from "@/lib/workspaces/types";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import { workflowsApi } from "@/lib/workflows/client";
import type { AgentDefinition } from "@apex/protocol/agents";
import {
  TASK_PRIORITIES,
  TASK_PRIORITY_LABELS,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  type TaskLabel,
  type TaskPriority,
  type TaskStatus,
} from "@apex/protocol/tasks";
import {
  DEFAULT_SCHEDULE_OVERLAP,
  describeWorkflowOutput,
  describeWorkflowTrigger,
  formatScheduleInterval,
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MAX_WORKFLOW_DESCRIPTION_CHARS,
  MAX_WORKFLOW_NAME_CHARS,
  MAX_WORKFLOW_NODE_NAME_CHARS,
  MAX_WORKFLOW_NODES,
  MAX_WORKFLOW_OUTPUT_API_KEY_CHARS,
  MAX_WORKFLOW_OUTPUT_BODY_CHARS,
  MAX_WORKFLOW_OUTPUT_TITLE_CHARS,
  MAX_WORKFLOW_OUTPUT_URL_CHARS,
  MAX_WORKFLOW_PROMPT_CHARS,
  parseWorkflowGraph,
  type WorkflowDetail,
  type WorkflowExecutor,
  type WorkflowHandover,
  type WorkflowOutputType,
  type WorkflowOutputWebhookMethod,
  type WorkflowScheduleOverlap,
  type WorkflowSessionEventKind,
  type WorkflowSessionRunOutcome,
  type WorkflowTaskEventKind,
  type WorkflowTriggerKind,
  type WorkflowTriggerSummary,
  type WorkflowWebhookSecret,
  WORKFLOW_OUTPUT_TYPES,
  WORKFLOW_OUTPUT_WEBHOOK_METHODS,
  workflowNameKey,
  workflowOutputVariable,
  workflowUpstreamIds,
  type WorkflowVariableIssue,
  workflowVariableIssues,
} from "@apex/protocol/workflows";

import { PageHeader } from "../page-header";
import { useTaskLabels } from "../tasks/hooks";
import { LabelDot } from "../tasks/task-labels";
import { MemberAvatar } from "../tasks/task-meta";
import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaceMembers } from "../workspaces/use-workspace-members";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import {
  defaultOutputName,
  defaultTriggerName,
  edgeId,
  emptyOutputData,
  firstFreeNodeId,
  FLOW_NODE_BASE_DEFAULTS,
  type FlowEdge,
  type FlowNode,
  type FlowNodeData,
  graphKey,
  isDefaultOutputName,
  isDefaultTriggerName,
  layoutGraph,
  NODE_HEIGHT,
  NODE_WIDTH,
  outputConfigOfData,
  OUTPUT_NODE_TYPE,
  outputPathsOf,
  reachableIds,
  renameVariables,
  toFlow,
  toFlowEdge,
  toWorkflowGraph,
  triggerConfigOfData,
  uniqueName,
  wouldLoop,
} from "./graph/model";
import { PromptEditor } from "./graph/prompt-editor";
import {
  type CanvasNodeState,
  FIT_VIEW,
  OUTPUT_META,
  TRIGGER_META,
  WorkflowCanvas,
} from "./graph/workflow-canvas";
import { DeleteWorkflowDialog, fullDate, messageOf, PausedBadge, timeUntil } from "./shared";

/** What the last load or save left behind, to tell whether the editor is dirty. */
type Snapshot = { name: string; description: string; graphKey: string };

type LoadState = "loading" | "ready" | "not-found" | "error";

/** Space between a node and the one added after it. */
const NEXT_X = NODE_WIDTH + 104;
const NEXT_Y = NODE_HEIGHT + 44;
const DEFAULT_NODE_NAME = "Agent";

/** What a trigger can be. */
const TRIGGER_OPTIONS: { value: WorkflowTriggerKind; label: string }[] = [
  { value: "manual", label: "Manual — press Run" },
  { value: "schedule", label: "Schedule — run on an interval" },
  { value: "webhook", label: "Webhook — POST to a secret link" },
  { value: "task_event", label: "Task event — a task changes" },
  { value: "session_event", label: "Session event — a chat session changes" },
];

type IntervalUnit = "minutes" | "hours" | "days";

const INTERVAL_UNIT_MINUTES: Record<IntervalUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1_440,
};

const INTERVAL_UNITS: { value: IntervalUnit; label: string }[] = [
  { value: "minutes", label: "Minutes" },
  { value: "hours", label: "Hours" },
  { value: "days", label: "Days" },
];

/** The unit an interval reads best in: whole days, whole hours, else minutes. */
function intervalUnitOf(minutes: number): IntervalUnit {
  if (minutes >= 1_440 && minutes % 1_440 === 0) return "days";
  if (minutes >= 60 && minutes % 60 === 0) return "hours";
  return "minutes";
}

/** Whether a schedule may start a run while another is still going. */
const PARALLEL_OPTIONS = [
  { value: "block", label: "Block — one run at a time" },
  { value: "allow", label: "Allow — runs may overlap" },
];

/** What a schedule that blocks parallel runs does with the run that was due. */
const BLOCKED_RUN_OPTIONS: { value: WorkflowScheduleOverlap; label: string }[] = [
  { value: "queue", label: "Queue it — start when that run finishes" },
  { value: "skip", label: "Skip it — wait for the next scheduled run" },
];

const OVERLAP_HINTS: Record<WorkflowScheduleOverlap, string> = {
  queue: "At most one run waits, however many scheduled times pass meanwhile.",
  skip: "The skip is noted in the log of the run that was still going.",
  allow: "Every scheduled run starts on time. Runs that take longer than the interval add up.",
};

const TASK_EVENT_OPTIONS: { value: WorkflowTaskEventKind; label: string }[] = [
  { value: "created", label: "A task is created" },
  { value: "status_changed", label: "A task's status changes" },
  { value: "completed", label: "A task is completed" },
  { value: "reopened", label: "A task is reopened" },
  { value: "comment_added", label: "A comment is added" },
  { value: "assigned", label: "A task's assignee changes" },
  { value: "priority_changed", label: "A task's priority changes" },
  { value: "label_added", label: "A task gets a label" },
];

const COMMENT_BY_OPTIONS = [
  { value: "any", label: "Anyone" },
  { value: "user", label: "A person" },
  { value: "agent", label: "An agent" },
];

const SESSION_EVENT_OPTIONS: { value: WorkflowSessionEventKind; label: string }[] = [
  { value: "created", label: "A session is created" },
  { value: "prompt_sent", label: "A prompt is sent to a session" },
  { value: "run_finished", label: "A session's run finishes" },
  { value: "archived", label: "A session is archived" },
  { value: "unarchived", label: "A session is restored" },
  { value: "deleted", label: "A session is deleted" },
];

const RUN_OUTCOME_OPTIONS: { value: WorkflowSessionRunOutcome; label: string }[] = [
  { value: "completed", label: "Succeeds" },
  { value: "failed", label: "Fails" },
  { value: "cancelled", label: "Is cancelled" },
];

/** What an output node can deliver. */
const OUTPUT_TYPE_OPTIONS: { value: WorkflowOutputType; label: string }[] =
  WORKFLOW_OUTPUT_TYPES.map((type) =>
    type === "notification"
      ? { value: type, label: "Notification — every member's inbox" }
      : { value: type, label: "Webhook — call a URL" }
  );

/** The methods a webhook output node may call with. */
const WEBHOOK_METHOD_OPTIONS: { value: WorkflowOutputWebhookMethod; label: string }[] =
  WORKFLOW_OUTPUT_WEBHOOK_METHODS.map((method) => ({ value: method, label: method }));

/** Edit a workflow's name and description and its graph of agent nodes. */
export function WorkflowEditorScreen({ workflowId }: { workflowId: string }) {
  const workspace = useWorkspaceSlug();
  const [loaded, setLoaded] = useState<{
    detail: WorkflowDetail;
    agents: AgentDefinition[];
  } | null>(null);
  const [loadState, setLoadState] = useState<LoadState>("loading");

  useEffect(() => {
    let cancelled = false;
    // Agent nodes pick from the executor's agents: the workflow runs as them.
    workflowsApi
      .get(workspace, workflowId)
      .then(async (detail) => ({
        detail,
        agents: detail.executor ? await agentsApi.list(workspace, detail.executor.id) : [],
      }))
      .then(
        ({ detail, agents }) => {
          if (cancelled) return;
          setLoaded({ detail, agents });
          setLoadState("ready");
        },
        (err) => {
          if (cancelled) return;
          setLoadState(err instanceof ApiError && err.status === 404 ? "not-found" : "error");
        }
      );
    return () => {
      cancelled = true;
    };
  }, [workflowId, workspace]);

  if (loadState !== "ready" || !loaded) {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <PageHeader title="Workflow" />
        {loadState === "loading" ? (
          <p className="px-4 py-6 text-muted-foreground text-sm">Loading the workflow…</p>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="font-medium">
              {loadState === "not-found" ? "Workflow not found" : "Couldn't load this workflow"}
            </p>
            <p className="text-muted-foreground text-sm">
              {loadState === "not-found"
                ? "It may have been deleted."
                : "Check that the API is reachable and try again."}
            </p>
            <Link className={buttonVariants({ variant: "outline" })} href={workspaceHref(workspace, "/workflows")}>
              Back to Workflows
            </Link>
          </div>
        )}
      </main>
    );
  }

  return (
    <ReactFlowProvider>
      <WorkflowEditor agents={loaded.agents} initial={loaded.detail} workflowId={workflowId} />
    </ReactFlowProvider>
  );
}

const snapshotOf = (detail: WorkflowDetail): Snapshot => {
  // Through the editor's model, so a graph laid out on load compares equal.
  const { nodes, edges } = toFlow(detail.graph);
  return {
    name: detail.name,
    description: detail.description,
    graphKey: graphKey(toWorkflowGraph(nodes, edges)),
  };
};

/** A default name the editor gave, which picking an agent may replace. */
const isPlaceholderName = (name: string, previousAgent: AgentDefinition | undefined) => {
  const key = workflowNameKey(name);
  if (!key || /^agent( \d+)?$/.test(key)) return true;
  if (!previousAgent) return false;
  const agentKey = workflowNameKey(previousAgent.name);
  return key === agentKey || (key.startsWith(`${agentKey} `) && /^\d+$/.test(key.slice(agentKey.length + 1)));
};

function WorkflowEditor({
  workflowId,
  initial,
  agents: initialAgents,
}: {
  workflowId: string;
  initial: WorkflowDetail;
  /** The executor's agents, which agent nodes pick from. */
  agents: AgentDefinition[];
}) {
  const router = useRouter();
  const workspace = useWorkspaceSlug();
  const { role } = useWorkspaces();
  const { user } = useCurrentUser();
  /** The workspace's members, for an "assigned to" task trigger. */
  const { members } = useWorkspaceMembers();
  /** The member the workflow runs as, as last saved. */
  const [executor, setExecutor] = useState<WorkflowExecutor | null>(initial.executor);
  /** A pending request for another member to take the workflow over. */
  const [handover, setHandover] = useState<WorkflowHandover | null>(initial.handover);
  /** The executor's agents; your own once you take the workflow over. */
  const [agents, setAgents] = useState<AgentDefinition[]>(initialAgents);
  /** You pressed "Take over": the next save makes you the executor. */
  const [takingOver, setTakingOver] = useState(false);
  const [takeOverBusy, setTakeOverBusy] = useState(false);
  /** The handover dialog is open (admins picking a member to hand it to). */
  const [handoverOpen, setHandoverOpen] = useState(false);
  const [handoverBusy, setHandoverBusy] = useState(false);
  /** The workspace's task labels, for a "task gets a label" trigger. */
  const { labels: taskLabels } = useTaskLabels();
  /** Pausing and deleting are admin-only; members can view and Run. */
  const canManage = role !== null && isWorkspaceAdmin(role);
  const flow = useReactFlow<FlowNode, FlowEdge>();
  const canvasRef = useRef<HTMLDivElement>(null);
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [nodes, setNodes] = useState<FlowNode[]>(() => toFlow(initial.graph).nodes);
  const [edges, setEdges] = useState<FlowEdge[]>(() => toFlow(initial.graph).edges);
  const [base, setBase] = useState<Snapshot>(() => snapshotOf(initial));
  /** The trigger as the server sees it: schedule state and webhook link state. */
  const [triggerInfo, setTriggerInfo] = useState<WorkflowTriggerSummary>(initial.trigger);
  /** A secret returned by rotate; shown once in a dialog, never stored. */
  const [webhookSecret, setWebhookSecret] = useState<WorkflowWebhookSecret | null>(null);
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  /** The workflow's on/off state, as the server last reported it. */
  const [active, setActive] = useState(initial.active);
  const [toggling, setToggling] = useState(false);
  /** A delete is confirming; the dialog stays open while it runs. */
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /** The "Saved" note next to the buttons; cleared after a moment. */
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /**
   * The name each node's variables are written with. Renames rewrite
   * `{{old.output}}` to the new name on every keystroke; while the name is
   * empty or taken by another node, the variables keep the last good one.
   */
  const variableNames = useRef(new Map<string, string>());
  /**
   * Each node's output from the latest runs (the newest run, and the newest
   * one a trigger started), so prompts can offer the paths a real payload
   * had: a webhook body's fields once the hook has been called.
   */
  const [samples, setSamples] = useState<ReadonlyMap<string, string>>(() => new Map());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const runs = await workflowsApi.listRuns(workspace, workflowId);
        const picks = [runs[0], runs.find((run) => run.trigger !== "manual")].filter(
          (run, index, all): run is NonNullable<typeof run> =>
            !!run && all.findIndex((other) => other?.id === run.id) === index
        );
        const details = await Promise.all(
          picks.map((run) => workflowsApi.getRun(workspace, workflowId, run.id))
        );
        const outputs = new Map<string, string>();
        for (const detail of details) {
          for (const node of detail.nodes) {
            if (node.output && !outputs.has(node.nodeId)) outputs.set(node.nodeId, node.output);
          }
        }
        if (!cancelled) setSamples(outputs);
      } catch {
        // Suggestions from earlier runs are a nicety; the editor works without them.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workflowId, workspace]);

  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const graph = useMemo(() => toWorkflowGraph(nodes, edges), [nodes, edges]);
  const issues = useMemo(() => workflowVariableIssues(graph), [graph]);
  const reachable = useMemo(() => reachableIds(nodes, edges), [nodes, edges]);
  const dirty =
    takingOver ||
    name !== base.name ||
    description !== base.description ||
    graphKey(graph) !== base.graphKey;
  const memberById = useMemo(
    () => new Map((members ?? []).map((member) => [member.userId, member])),
    [members]
  );
  const selectedNodes = nodes.filter((node) => node.selected);
  const selected = selectedNodes.length === 1 ? selectedNodes[0] : null;
  const full = nodes.length >= MAX_WORKFLOW_NODES;
  /** The workflow was handed to the signed-in member to take over. */
  const handoverToMe = handover?.to.id === user.id;
  /** Members an admin can hand the workflow to (not you, not the current executor). */
  const handoverCandidates = (members ?? [])
    .filter((member) => member.userId !== user.id && member.userId !== executor?.id)
    .sort((a, b) => a.name.localeCompare(b.name));

  const nodeState = useMemo(() => {
    const state = new Map<string, CanvasNodeState>();
    for (const node of nodes) {
      if (node.type === "trigger") {
        const problems: string[] = [];
        if (node.data.triggerKind === "schedule") {
          const every = node.data.scheduleEveryMinutes;
          if (!Number.isInteger(every) || every < 1 || every > MAX_SCHEDULE_INTERVAL_MINUTES) {
            problems.push("Pick a valid interval");
          }
        }
        if (
          node.data.triggerKind === "task_event" &&
          node.data.taskEvent.on === "assigned" &&
          node.data.taskEvent.toUserId &&
          members !== null &&
          !memberById.has(node.data.taskEvent.toUserId)
        ) {
          problems.push("Its assignee filter left the workspace");
        }
        state.set(node.id, {
          triggerLabel: describeWorkflowTrigger(triggerConfigOfData(node.data)),
          problems,
        });
        continue;
      }
      if (node.type === OUTPUT_NODE_TYPE) {
        const problems: string[] = [];
        if (!node.data.name.trim()) problems.push("Give it a name");
        if (node.data.outputType === "notification" && !node.data.notificationTitle.trim()) {
          problems.push("Write a title");
        }
        if (node.data.outputType === "webhook" && !node.data.webhookUrl.trim()) {
          problems.push("Add a URL");
        }
        if (!reachable.has(node.id)) problems.push("Not connected to the trigger");
        const unreadable = issues.filter((issue) => issue.nodeId === node.id).length;
        if (unreadable) {
          problems.push(
            unreadable === 1 ? "A variable can't be read" : `${unreadable} variables can't be read`
          );
        }
        state.set(node.id, {
          outputLabel: describeWorkflowOutput(outputConfigOfData(node.data)),
          problems,
        });
        continue;
      }
      const agent = agentById.get(node.data.agentId);
      const problems: string[] = [];
      if (!node.data.name.trim()) problems.push("Give it a name");
      if (!node.data.agentId) problems.push("Pick an agent");
      else if (!agent) problems.push("Its agent isn't one of the executor's");
      if (!node.data.prompt.trim()) problems.push("Write a prompt");
      if (!reachable.has(node.id)) problems.push("Not connected to the trigger");
      const unreadable = issues.filter((issue) => issue.nodeId === node.id).length;
      if (unreadable) {
        problems.push(
          unreadable === 1 ? "A variable can't be read" : `${unreadable} variables can't be read`
        );
      }
      state.set(node.id, { agentName: agent?.name ?? null, problems });
    }
    return state;
  }, [nodes, agentById, memberById, members, reachable, issues]);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 2_000);
    return () => clearTimeout(timer);
  }, [saved]);

  // Unsaved edits: ask before the tab closes.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const select = useCallback((id: string | null) => {
    setNodes((current) =>
      current.map((node) =>
        node.selected === (node.id === id) ? node : { ...node, selected: node.id === id }
      )
    );
    setEdges((current) =>
      current.some((edge) => edge.selected)
        ? current.map((edge) => (edge.selected ? { ...edge, selected: false } : edge))
        : current
    );
  }, []);

  /** Pan to a node unless it is already fully on screen. */
  const reveal = useCallback(
    (position: XYPosition) => {
      const box = canvasRef.current?.getBoundingClientRect();
      if (!box) return;
      const { x, y, zoom } = flow.getViewport();
      const left = -x / zoom;
      const top = -y / zoom;
      const inside =
        position.x >= left &&
        position.y >= top &&
        position.x + NODE_WIDTH <= left + box.width / zoom &&
        position.y + NODE_HEIGHT <= top + box.height / zoom;
      if (inside) return;
      // From the measured box, not React Flow's size: right after the panel
      // opens, React Flow may not have seen the canvas shrink yet.
      void flow.setViewport(
        {
          x: box.width / 2 - (position.x + NODE_WIDTH / 2) * zoom,
          y: box.height / 2 - (position.y + NODE_HEIGHT / 2) * zoom,
          zoom,
        },
        { duration: 300 }
      );
    },
    [flow]
  );

  // The properties panel narrows the canvas: keep the node being edited in view.
  const selectedId = selected?.id ?? null;
  useEffect(() => {
    if (!selectedId) return;
    const frame = requestAnimationFrame(() => {
      const node = flow.getNode(selectedId);
      if (node) reveal(node.position);
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedId, flow, reveal]);

  /** A free spot right of `after`, moving down past nodes already there. */
  const spotAfter = useCallback(
    (after: FlowNode, all: FlowNode[]): XYPosition => {
      const spot = { x: after.position.x + NEXT_X, y: after.position.y };
      const taken = (y: number) =>
        all.some(
          (node) =>
            Math.abs(node.position.x - spot.x) < NODE_WIDTH &&
            Math.abs(node.position.y - y) < NODE_HEIGHT
        );
      while (taken(spot.y)) spot.y += NEXT_Y;
      return spot;
    },
    []
  );

  /**
   * Add a node, wired after `after` (else after the selected node, else after
   * the right-most node nothing follows yet). An `output` node starts as a
   * notification; its panel switches the type.
   */
  const addNode = useCallback(
    (opts: { kind?: "agent" | "output"; after?: string; position?: XYPosition } = {}) => {
      if (nodes.length >= MAX_WORKFLOW_NODES) {
        setSaveError(`At most ${MAX_WORKFLOW_NODES} nodes per workflow.`);
        return;
      }
      const sinks = nodes.filter((node) => !edges.some((edge) => edge.source === node.id));
      const fallback = [...(sinks.length ? sinks : nodes)].sort(
        (a, b) => b.position.x - a.position.x || Math.abs(a.position.y) - Math.abs(b.position.y)
      )[0];
      const after =
        nodes.find((node) => node.id === opts.after) ??
        (opts.after === undefined ? selected : null) ??
        fallback;
      const id = firstFreeNodeId(nodes);
      const position = opts.position ?? (after ? spotAfter(after, nodes) : { x: 0, y: 0 });
      const node: FlowNode = {
        id,
        type: opts.kind === "output" ? OUTPUT_NODE_TYPE : "agent",
        position,
        selected: true,
        data: {
          ...FLOW_NODE_BASE_DEFAULTS,
          ...(opts.kind === "output"
            ? {
                ...emptyOutputData("notification"),
                name: uniqueName(defaultOutputName("notification"), nodes),
              }
            : { agentId: "", prompt: "", name: uniqueName(DEFAULT_NODE_NAME, nodes) }),
        },
      };
      setNodes((current) => [
        ...current.map((item) => (item.selected ? { ...item, selected: false } : item)),
        node,
      ]);
      if (after) {
        setEdges((current) => [
          ...current.map((edge) => (edge.selected ? { ...edge, selected: false } : edge)),
          toFlowEdge(after.id, id),
        ]);
      }
      setSaveError(null);
      requestAnimationFrame(() => reveal(position));
    },
    [nodes, edges, selected, spotAfter, reveal]
  );

  const addAfter = useCallback((id: string) => addNode({ after: id }), [addNode]);

  const updateNode = (id: string, patch: Partial<FlowNodeData>) => {
    let next = nodes.map((node) =>
      node.id === id ? { ...node, data: { ...node.data, ...patch } } : node
    );
    if (patch.name !== undefined) {
      const names = variableNames.current;
      const before = nodes.find((node) => node.id === id);
      if (!names.has(id) && before) names.set(id, before.data.name);
      const to = patch.name;
      const taken = next.some(
        (node) => node.id !== id && workflowNameKey(node.data.name) === workflowNameKey(to)
      );
      if (to.trim() && !taken) {
        next = renameVariables(next, id, names.get(id) ?? "", to);
        names.set(id, to);
      }
    }
    setNodes(next);
    setSaveError(null);
  };

  const pickAgent = (node: FlowNode, agentId: string) => {
    const agent = agentById.get(agentId);
    const patch: Partial<FlowNodeData> = { agentId };
    if (agent && isPlaceholderName(node.data.name, agentById.get(node.data.agentId))) {
      patch.name = uniqueName(agent.name, nodes, node.id);
    }
    updateNode(node.id, patch);
  };

  /**
   * Make yourself the executor on the next save: agent nodes then pick from
   * your agents, matched by name to the ones they ran before.
   */
  const takeOver = async () => {
    if (takeOverBusy) return;
    setTakeOverBusy(true);
    setSaveError(null);
    try {
      const mine = await agentsApi.list(workspace);
      const byName = new Map(mine.map((agent) => [agent.name.trim().toLowerCase(), agent]));
      setNodes((current) =>
        current.map((node) => {
          if (node.type !== "agent") return node;
          const previous = agentById.get(node.data.agentId);
          const match = previous ? byName.get(previous.name.trim().toLowerCase()) : undefined;
          return { ...node, data: { ...node.data, agentId: match?.id ?? "" } };
        })
      );
      setAgents(mine);
      setTakingOver(true);
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't load your agents"));
    } finally {
      setTakeOverBusy(false);
    }
  };

  /** Ask another member to take the workflow over; they still have to accept it. */
  const requestHandover = async (memberId: string) => {
    if (handoverBusy) return;
    setHandoverBusy(true);
    setSaveError(null);
    try {
      const updated = await workflowsApi.update(workspace, workflowId, {
        handoverTo: memberId,
      });
      setExecutor(updated.executor);
      setHandover(updated.handover);
      setHandoverOpen(false);
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't hand over the workflow"));
    } finally {
      setHandoverBusy(false);
    }
  };

  /** Cancel a pending handover (an admin) or decline one addressed to you. */
  const cancelHandover = async () => {
    if (handoverBusy) return;
    setHandoverBusy(true);
    setSaveError(null);
    try {
      const updated = await workflowsApi.update(workspace, workflowId, { handoverTo: null });
      setExecutor(updated.executor);
      setHandover(updated.handover);
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't cancel the handover"));
    } finally {
      setHandoverBusy(false);
    }
  };

  const deleteNode = (id: string) => {
    void flow.deleteElements({ nodes: [{ id }] });
  };

  /** Deleting a node in a chain wires its predecessors to its successors. */
  const onNodesDelete = useCallback(
    (deleted: FlowNode[]) => {
      const gone = new Set(deleted.map((node) => node.id));
      const bridges: FlowEdge[] = [];
      for (const node of deleted) {
        const before = edges.filter((e) => e.target === node.id && !gone.has(e.source));
        const after = edges.filter((e) => e.source === node.id && !gone.has(e.target));
        for (const { source } of before) {
          for (const { target } of after) bridges.push(toFlowEdge(source, target));
        }
      }
      if (!bridges.length) return;
      setEdges((current) => {
        const next = [...current];
        for (const bridge of bridges) {
          if (next.some((edge) => edge.id === bridge.id)) continue;
          if (wouldLoop(next, bridge.source, bridge.target)) continue;
          next.push(bridge);
        }
        return next;
      });
    },
    [edges]
  );

  const deleteEdge = useCallback((id: string) => {
    setEdges((current) => current.filter((edge) => edge.id !== id));
  }, []);

  const isValidConnection = useCallback(
    (connection: Connection | FlowEdge) => {
      const { source, target } = connection;
      if (!source || !target || source === target) return false;
      if (nodes.find((node) => node.id === target)?.type === "trigger") return false;
      if (edges.some((edge) => edge.id === edgeId(source, target))) return false;
      return !wouldLoop(edges, source, target);
    },
    [nodes, edges]
  );

  const onConnect = useCallback((connection: Connection) => {
    setEdges((current) =>
      current.some((edge) => edge.id === edgeId(connection.source, connection.target))
        ? current
        : [...current, toFlowEdge(connection.source, connection.target)]
    );
    setSaveError(null);
  }, []);

  // A connection dropped on empty canvas adds a node there, wired to it.
  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      if (state.isValid || state.toHandle || !state.fromNode) return;
      if (state.fromHandle?.type !== "source") return;
      const point = "changedTouches" in event ? event.changedTouches[0] : event;
      if (!point) return;
      const under = document.elementFromPoint(point.clientX, point.clientY);
      if (!under?.closest(".react-flow__pane") || under.closest(".react-flow__node")) return;
      const drop = flow.screenToFlowPosition({ x: point.clientX, y: point.clientY });
      addNode({
        after: state.fromNode.id,
        position: { x: Math.round(drop.x), y: Math.round(drop.y - NODE_HEIGHT / 2) },
      });
    },
    [flow, addNode]
  );

  const tidy = () => {
    const trigger = nodes.find((node) => node.type === "trigger");
    const ids = nodes.map((node) => node.id);
    const layout = layoutGraph(
      trigger ? [trigger.id, ...ids.filter((id) => id !== trigger.id)] : ids,
      edges.map((edge) => ({ from: edge.source, to: edge.target })),
      trigger?.id
    );
    setNodes((current) =>
      current.map((node) => ({ ...node, position: layout.get(node.id) ?? node.position }))
    );
    requestAnimationFrame(() => {
      void flow.fitView({ ...FIT_VIEW, duration: 400 });
    });
  };

  const save = async (): Promise<boolean> => {
    if (saving) return false;
    setSaveError(null);
    const trimmed = name.trim();
    if (!trimmed) {
      setSaveError("Give the workflow a name.");
      return false;
    }
    // The backend validates too; catching it here keeps a broken graph unsaved.
    const parsed = parseWorkflowGraph(graph);
    if (!parsed.ok) {
      setSaveError(parsed.error);
      // Select the trigger, else the node the error is about, in validator order.
      const culprit =
        nodes.find(
          (node) =>
            node.type === "agent" &&
            (!node.data.name.trim() || !node.data.agentId || !node.data.prompt.trim())
        ) ??
        nodes.find(
          (node) =>
            node.type === OUTPUT_NODE_TYPE &&
            (!node.data.name.trim() ||
              (node.data.outputType === "notification" &&
                !node.data.notificationTitle.trim()) ||
              (node.data.outputType === "webhook" && !node.data.webhookUrl.trim()))
        ) ??
        nodes.find((node) => !reachable.has(node.id)) ??
        nodes.find((node) => issues.some((issue) => issue.nodeId === node.id)) ??
        nodes.find((node) => node.type === "trigger");
      if (culprit) select(culprit.id);
      return false;
    }
    setSaving(true);
    try {
      const updated = await workflowsApi.update(workspace, workflowId, {
        name: trimmed,
        description,
        graph: parsed.graph,
        ...(takingOver ? { executorId: user.id } : {}),
      });
      setExecutor(updated.executor);
      setHandover(updated.handover);
      setTakingOver(false);
      const next = toFlow(updated.graph);
      const selectedIds = new Set(nodes.filter((node) => node.selected).map((node) => node.id));
      setName(updated.name);
      setDescription(updated.description);
      setTriggerInfo(updated.trigger);
      setNodes(next.nodes.map((node) => ({ ...node, selected: selectedIds.has(node.id) })));
      setEdges(next.edges);
      setBase(snapshotOf(updated));
      setSaved(true);
      return true;
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't save the workflow"));
      return false;
    } finally {
      setSaving(false);
    }
  };

  // ⌘S / Ctrl+S saves.
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const start = async () => {
    if (starting) return;
    setStarting(true);
    setSaveError(null);
    try {
      const started = await workflowsApi.startRun(workspace, workflowId);
      router.push(workspaceHref(workspace, `/workflows/${workflowId}/runs/${started.id}`));
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't start the workflow"));
      setStarting(false);
    }
  };

  /**
   * Turn the workflow on or off. Saved server-side on its own, apart from any
   * unsaved graph edits; the answer's trigger carries the new schedule state.
   */
  const toggleActive = async () => {
    if (toggling) return;
    setToggling(true);
    setSaveError(null);
    try {
      const updated = await workflowsApi.update(workspace, workflowId, {
        active: !active,
      });
      setActive(updated.active);
      setTriggerInfo(updated.trigger);
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't change the workflow"));
    } finally {
      setToggling(false);
    }
  };

  /** Delete the workflow and leave the editor. */
  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    setSaveError(null);
    try {
      await workflowsApi.remove(workspace, workflowId);
      router.push(workspaceHref(workspace, "/workflows"));
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't delete the workflow"));
      setDeleting(false);
    }
  };

  /** Create (or replace) the webhook link; the secret is shown once. */
  const createWebhookLink = async () => {
    if (webhookBusy) return;
    setWebhookBusy(true);
    setSaveError(null);
    try {
      // The server only issues a secret for a saved webhook trigger.
      if (dirty && !(await save())) return;
      const webhook = await workflowsApi.rotateWebhook(workspace, workflowId);
      setWebhookSecret(webhook);
      setTriggerInfo((current) => ({
        ...current,
        kind: "webhook",
        webhook: {
          configured: true,
          hint: webhook.hint,
          createdAt: webhook.createdAt,
          path: webhook.path,
        },
      }));
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't create the webhook link"));
    } finally {
      setWebhookBusy(false);
    }
  };

  const revokeWebhookLink = async () => {
    if (webhookBusy) return;
    setWebhookBusy(true);
    setSaveError(null);
    try {
      await workflowsApi.revokeWebhook(workspace, workflowId);
      setTriggerInfo((current) => ({
        ...current,
        webhook: { ...current.webhook, configured: false, hint: null, createdAt: null },
      }));
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't revoke the webhook link"));
    } finally {
      setWebhookBusy(false);
    }
  };

  const title = (
    <span className="flex w-32 min-w-0 flex-col sm:w-64">
      <input
        aria-label="Workflow name"
        className="-mx-1 w-[calc(100%+0.5rem)] min-w-0 rounded-sm border-0 bg-transparent px-1 py-0.5 font-medium text-sm outline-none placeholder:text-muted-foreground hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
        maxLength={MAX_WORKFLOW_NAME_CHARS}
        onChange={(event) => setName(event.currentTarget.value)}
        placeholder="Workflow name"
        value={name}
      />
      <input
        aria-label="Workflow description"
        className="-mx-1 w-[calc(100%+0.5rem)] min-w-0 rounded-sm border-0 bg-transparent px-1 text-[11px] text-muted-foreground outline-none placeholder:text-muted-foreground hover:bg-muted/60 focus-visible:bg-muted/60"
        maxLength={MAX_WORKFLOW_DESCRIPTION_CHARS}
        onChange={(event) => setDescription(event.currentTarget.value)}
        placeholder="Add a description"
        value={description}
      />
    </span>
  );

  /** Every node but the trigger — agents and outputs alike. */
  const nodeCount = nodes.length - 1;

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader tabTitle={base.name} title={title}>
        {saved && <span className="hidden text-muted-foreground text-xs sm:inline">Saved</span>}
        {dirty && !saved && (
          <span className="hidden text-muted-foreground text-xs sm:inline">Unsaved changes</span>
        )}
        {!active && <PausedBadge />}
        <Link
          aria-label="Runs"
          className={buttonVariants({ size: "sm", variant: "outline" })}
          href={workspaceHref(workspace, `/workflows/${workflowId}/runs`)}
          title="Runs"
        >
          <HistoryIcon />
          <span className="hidden sm:inline">Runs</span>
        </Link>
        {canManage && (
          <Button
            disabled={toggling}
            onClick={() => void toggleActive()}
            size="sm"
            title={
              active
                ? "Pause: its schedule, webhook, task and session triggers stop starting runs. Run still works."
                : "Turn on: its triggers start runs again"
            }
            variant="outline"
          >
            {active ? <PauseIcon /> : <PlayIcon />}
            <span className="hidden sm:inline">
              {toggling ? "Working…" : active ? "Pause" : "Turn on"}
            </span>
          </Button>
        )}
        <Button
          disabled={starting}
          onClick={start}
          size="sm"
          title={dirty ? "Runs the saved version — save your changes first" : "Run this workflow"}
          variant="outline"
        >
          <PlayIcon />
          {starting ? "Starting…" : "Run"}
        </Button>
        <Button disabled={!dirty || saving} onClick={save} size="sm" title="Save (⌘S)">
          <SaveIcon />
          {saving ? "Saving…" : "Save"}
        </Button>
        <Dialog onOpenChange={setConfirmDelete} open={confirmDelete}>
          {canManage && (
            <DialogTrigger render={<Button size="sm" title="Delete this workflow" variant="ghost" />}>
              <Trash2Icon />
              <span className="hidden sm:inline">Delete</span>
            </DialogTrigger>
          )}
          {confirmDelete && (
            <DeleteWorkflowDialog
              busy={deleting}
              name={name.trim() || "this workflow"}
              onDelete={() => void remove()}
            />
          )}
        </Dialog>
      </PageHeader>

      {saveError && (
        <div
          className="flex items-start gap-2 border-b bg-destructive/5 px-4 py-2 text-destructive text-sm"
          role="alert"
        >
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
          <span>{saveError}</span>
          <Button
            aria-label="Dismiss"
            className="ml-auto"
            onClick={() => setSaveError(null)}
            size="icon-xs"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-4 py-1.5 text-muted-foreground text-xs">
        <UserRoundIcon className="size-3.5 shrink-0" />
        {takingOver ? (
          <span>
            Save to take it over: it will run as <span className="font-medium text-foreground">you</span>,
            with your agents and model secrets.
          </span>
        ) : handoverToMe ? (
          <span>
            You&apos;ve been asked to take this workflow over: it will run as{" "}
            <span className="font-medium text-foreground">you</span>, with your agents and model
            secrets once you take it over and save.
          </span>
        ) : executor ? (
          <span>
            Runs as{" "}
            <span className="font-medium text-foreground">
              {executor.id === user.id ? "you" : executor.name}
            </span>
            , with {executor.id === user.id ? "your" : "their"} agents and model secrets.
          </span>
        ) : (
          <span>Nobody runs this workflow yet: an admin has to take it over before its agents can run.</span>
        )}
        {handover && !handoverToMe && (
          <span>
            · handed to <span className="font-medium text-foreground">{handover.to.name}</span> — waiting
            for them to take it over.
          </span>
        )}
        {!takingOver && handoverToMe && (
          <>
            <Button
              disabled={takeOverBusy}
              onClick={() => void takeOver()}
              size="xs"
              title="Run this workflow as you, with your agents and model secrets"
              variant="outline"
            >
              {takeOverBusy ? "Loading your agents…" : "Take over"}
            </Button>
            <Button
              disabled={handoverBusy}
              onClick={() => void cancelHandover()}
              size="xs"
              title="Decline: keep the workflow running as it does now"
              variant="ghost"
            >
              Decline
            </Button>
          </>
        )}
        {canManage && !takingOver && !handoverToMe && executor?.id !== user.id && (
          <Button
            disabled={takeOverBusy}
            onClick={() => void takeOver()}
            size="xs"
            title="Run this workflow as you, with your agents and model secrets"
            variant="outline"
          >
            {takeOverBusy ? "Loading your agents…" : "Take over"}
          </Button>
        )}
        {canManage && !takingOver && handover && !handoverToMe && (
          <Button
            disabled={handoverBusy}
            onClick={() => void cancelHandover()}
            size="xs"
            title="Cancel the handover request"
            variant="outline"
          >
            {handoverBusy ? "Cancelling…" : "Cancel handover"}
          </Button>
        )}
        {canManage && !takingOver && !handover && (
          <Button
            disabled={handoverBusy}
            onClick={() => setHandoverOpen(true)}
            size="xs"
            title="Ask another member to take this workflow over: it will run as them, with their agents and model secrets"
            variant="outline"
          >
            Hand over…
          </Button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="relative min-h-72 min-w-0 flex-1 bg-muted/20" ref={canvasRef}>
          <WorkflowCanvas
            edges={edges}
            isValidConnection={isValidConnection}
            mode="edit"
            nodeState={nodeState}
            nodes={nodes}
            onAddAfter={full ? undefined : addAfter}
            onConnect={onConnect}
            onConnectEnd={onConnectEnd}
            onDeleteEdge={deleteEdge}
            onEdgesChange={(changes) => setEdges((current) => changes.applyTo(current))}
            onNodesChange={(changes) => setNodes((current) => changes.applyTo(current))}
            onNodesDelete={onNodesDelete}
          >
            <Panel className="m-3! flex items-center gap-1 rounded-lg border bg-card p-1 shadow-sm" position="top-left">
              <Button
                disabled={full}
                onClick={() => addNode()}
                size="sm"
                title={
                  full
                    ? `At most ${MAX_WORKFLOW_NODES} nodes per workflow.`
                    : selected
                      ? `Add an agent after ${selected.data.name || "the selected node"}`
                      : "Add an agent at the end of the graph"
                }
                variant="ghost"
              >
                <PlusIcon />
                Add agent
              </Button>
              <Button
                disabled={full}
                onClick={() => addNode({ kind: "output" })}
                size="sm"
                title={
                  full
                    ? `At most ${MAX_WORKFLOW_NODES} nodes per workflow.`
                    : selected
                      ? `Add an output after ${selected.data.name || "the selected node"}`
                      : "Add an output node at the end of the graph"
                }
                variant="ghost"
              >
                <BellIcon />
                Add output
              </Button>
              <Button
                disabled={nodes.length < 2}
                onClick={tidy}
                size="sm"
                title="Arrange the nodes left to right"
                variant="ghost"
              >
                <LayoutGridIcon />
                Tidy up
              </Button>
              <span className="px-2 text-muted-foreground text-xs tabular-nums">
                {nodeCount} / {MAX_WORKFLOW_NODES - 1}
              </span>
            </Panel>
            {nodeCount === 0 && (
              <Panel className="mt-16! pointer-events-none" position="top-center">
                <p className="flex items-center gap-2 rounded-full border bg-card/90 px-3 py-1.5 text-muted-foreground text-xs shadow-sm backdrop-blur">
                  <MousePointerClickIcon className="size-3.5" />
                  Add an agent or an output, or drag from the trigger&apos;s handle onto the canvas
                </p>
              </Panel>
            )}
            <Panel className="mb-3! hidden lg:block" position="bottom-center">
              <p className="pointer-events-none whitespace-nowrap rounded-full border bg-card/80 px-3 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur">
                Drag a handle to connect · Delete removes ·{" "}
                <code className="font-mono text-violet-600 dark:text-violet-400">
                  {"{{Node.output}}"}
                </code>{" "}
                reads an earlier node
              </p>
            </Panel>
          </WorkflowCanvas>
        </div>

        {selected && (
          <NodePanel
            active={active}
            agents={agents}
            description={description}
            graph={graph}
            issues={issues.filter((issue) => issue.nodeId === selected.id)}
            key={selected.id}
            node={selected}
            nodes={nodes}
            onClose={() => select(null)}
            onCreateWebhook={() => void createWebhookLink()}
            onDelete={() => deleteNode(selected.id)}
            onDescription={setDescription}
            onPickAgent={(agentId) => pickAgent(selected, agentId)}
            onRevokeWebhook={() => void revokeWebhookLink()}
            onUpdate={(patch) => updateNode(selected.id, patch)}
            problems={nodeState.get(selected.id)?.problems ?? []}
            samples={samples}
            taskLabels={taskLabels}
            members={members}
            executorName={
              takingOver || executor?.id === user.id ? "your" : executor ? `${executor.name}'s` : null
            }
            triggerInfo={triggerInfo}
            webhookBusy={webhookBusy}
          />
        )}
      </div>

      <Dialog
        onOpenChange={(open) => {
          if (!open) setWebhookSecret(null);
        }}
        open={webhookSecret !== null}
      >
        {webhookSecret && (
          <WebhookLinkDialog webhook={webhookSecret} onClose={() => setWebhookSecret(null)} />
        )}
      </Dialog>

      <Dialog onOpenChange={setHandoverOpen} open={handoverOpen}>
        {handoverOpen && (
          <HandoverDialog
            busy={handoverBusy}
            executorName={executor?.id === user.id ? "you" : (executor?.name ?? null)}
            members={handoverCandidates}
            onClose={() => setHandoverOpen(false)}
            onPick={(memberId) => void requestHandover(memberId)}
          />
        )}
      </Dialog>
    </main>
  );
}

function NodePanel({
  active,
  node,
  nodes,
  graph,
  agents,
  issues,
  problems,
  samples,
  taskLabels,
  members,
  executorName,
  description,
  triggerInfo,
  webhookBusy,
  onUpdate,
  onPickAgent,
  onDescription,
  onCreateWebhook,
  onRevokeWebhook,
  onDelete,
  onClose,
}: {
  /** Whether the workflow is turned on; automatic triggers start nothing while it is off. */
  active: boolean;
  node: FlowNode;
  nodes: FlowNode[];
  graph: ReturnType<typeof toWorkflowGraph>;
  agents: AgentDefinition[];
  issues: WorkflowVariableIssue[];
  problems: string[];
  /** Each node's output from a recent run, for path suggestions. */
  samples: ReadonlyMap<string, string>;
  /** The workspace's task labels; `null` while loading. */
  taskLabels: TaskLabel[] | null;
  /** The workspace's members, for an "assigned to" filter; `null` while loading. */
  members: WorkspaceMember[] | null;
  /** Whose agents the agent picker lists: "your", "Ada's", or null with no executor. */
  executorName: string | null;
  description: string;
  triggerInfo: WorkflowTriggerSummary;
  webhookBusy: boolean;
  onUpdate: (patch: Partial<FlowNodeData>) => void;
  onPickAgent: (agentId: string) => void;
  onDescription: (value: string) => void;
  onCreateWebhook: () => void;
  onRevokeWebhook: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const trigger = node.type === "trigger";
  const output = node.type === OUTPUT_NODE_TYPE;
  const workspace = useWorkspaceSlug();
  const [copied, setCopied] = useState(false);
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>(() =>
    intervalUnitOf(node.data.scheduleEveryMinutes)
  );
  const variable = workflowOutputVariable(node.data.name || "Node");
  /** The main value in this node's output (a webhook's body), read with a path. */
  const mainPath = useMemo(() => outputPathsOf(node)[0] ?? null, [node]);
  const triggerMeta = trigger ? TRIGGER_META[node.data.triggerKind] : null;
  const TriggerIcon = triggerMeta?.icon ?? ZapIcon;
  const outputMeta = output ? OUTPUT_META[node.data.outputType] : null;
  /** This node's issues split by the template they are written in. */
  const titleIssues = issues.filter((issue) => issue.template === "title");
  const bodyIssues = issues.filter((issue) => issue.template === "body");

  // Earlier nodes this prompt may read, nearest columns first: agent replies
  // and an automatic trigger's payload (the manual trigger has none).
  const sources = useMemo(() => {
    if (trigger) return [];
    const upstream = workflowUpstreamIds(graph, node.id);
    return nodes
      .filter(
        (item) =>
          (item.type === "agent" || item.data.triggerKind !== "manual") &&
          upstream.has(item.id) &&
          item.data.name.trim()
      )
      .sort((a, b) => b.position.x - a.position.x || a.position.y - b.position.y)
      .map((item) => ({
        id: item.id,
        name: item.data.name.trim(),
        paths: outputPathsOf(item, samples.get(item.id)),
      }));
  }, [graph, node.id, nodes, samples, trigger]);

  const missing = !!node.data.agentId && !agents.some((agent) => agent.id === node.data.agentId);
  /** An "assigned to" filter naming someone who left the workspace. */
  const assigneeMissing =
    !!node.data.taskEvent.toUserId &&
    members !== null &&
    !members.some((member) => member.userId === node.data.taskEvent.toUserId);
  const items = [
    ...agents.map((agent) => ({ value: agent.id, label: `${agent.name} (${agent.role})` })),
    ...(missing ? [{ value: node.data.agentId, label: "Missing agent" }] : []),
  ];
  const Icon = trigger ? TriggerIcon : (outputMeta?.icon ?? BotIcon);
  // Variable problems are listed under the template they are written in; the
  // rest go on top.
  const blocking = problems.filter((problem) => !/variable/.test(problem));

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(variable);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      // Clipboard refused (insecure origin); the variable is still visible.
    }
  };

  /** Switch the trigger kind, renaming the node when its name was a default. */
  const changeTriggerKind = (kind: WorkflowTriggerKind) => {
    const patch: Partial<FlowNodeData> = { triggerKind: kind };
    if (isDefaultTriggerName(node.data.name)) patch.name = defaultTriggerName(kind);
    onUpdate(patch);
  };

  /** Switch the output type, renaming the node when its name was a default. */
  const changeOutputType = (type: WorkflowOutputType) => {
    const patch: Partial<FlowNodeData> = { outputType: type };
    if (isDefaultOutputName(node.data.name)) patch.name = defaultOutputName(type);
    onUpdate(patch);
  };

  return (
    <aside
      aria-label="Node properties"
      className="flex max-h-[55%] w-full shrink-0 flex-col overflow-y-auto border-t bg-background md:max-h-none md:w-96 md:border-t-0 xl:w-[26rem] md:border-l"
    >
      <div className="sticky top-0 z-10 flex items-center gap-2.5 border-b bg-background/95 px-4 py-2.5 backdrop-blur">
        <span
          className={cn(
            "flex size-7 items-center justify-center rounded-md ring-1 ring-inset",
            trigger
              ? "bg-amber-500/15 text-amber-600 ring-amber-500/25 dark:text-amber-400"
              : output
                ? "bg-sky-500/15 text-sky-600 ring-sky-500/25 dark:text-sky-400"
                : "bg-violet-500/15 text-violet-600 ring-violet-500/25 dark:text-violet-400"
          )}
        >
          <Icon className="size-3.5" />
        </span>
        <h2 className="font-medium text-sm">
          {triggerMeta ? triggerMeta.label : outputMeta ? "Output node" : "Agent node"}
        </h2>
        <Button
          aria-label="Close properties"
          className="ml-auto"
          onClick={onClose}
          size="icon-sm"
          variant="ghost"
        >
          <XIcon />
        </Button>
      </div>

      <div className="space-y-5 p-4">
        {!trigger && blocking.length > 0 && (
          <div className="flex gap-2 rounded-md bg-amber-500/10 px-2.5 py-2 text-amber-700 text-xs dark:text-amber-400">
            <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
            <span>
              {blocking.join(" · ")}. An unfinished node can&apos;t be saved.
            </span>
          </div>
        )}

        <div className="space-y-1.5">
          <label className="block font-medium text-sm" htmlFor="node-name">
            Name
          </label>
          <Input
            id="node-name"
            maxLength={MAX_WORKFLOW_NODE_NAME_CHARS}
            onChange={(event) => onUpdate({ name: event.currentTarget.value })}
            value={node.data.name}
          />
          {(!trigger || node.data.triggerKind !== "manual") && (
            <p className="flex flex-wrap items-center gap-1 text-muted-foreground text-xs">
              Later nodes read its {trigger ? "payload" : output ? "result" : "reply"} as
              <button
                className="inline-flex items-center gap-1 rounded-md border border-violet-500/25 bg-violet-500/10 px-1.5 py-0.5 font-mono text-[11px] text-violet-700 transition-colors hover:border-violet-500/50 dark:text-violet-300"
                onClick={copy}
                title="Copy"
                type="button"
              >
                {variable}
                <CopyIcon className="size-3 opacity-70" />
              </button>
              {copied && <span>Copied</span>}
            </p>
          )}
          {mainPath && (
            <p className="text-muted-foreground text-xs">
              It&apos;s JSON, so a path reads one value of it, e.g.{" "}
              <code className="rounded bg-muted px-1 font-mono text-[11px]">
                {workflowOutputVariable(node.data.name || "Node", mainPath)}
              </code>
              {node.type === "trigger" && node.data.triggerKind === "webhook"
                ? " for the request body; add .field for one of its fields."
                : "."}
            </p>
          )}
        </div>

        {trigger ? (
          <>
            {!active && (
              <div className="flex gap-2 rounded-md bg-amber-500/10 px-2.5 py-2 text-amber-700 text-xs dark:text-amber-400">
                <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
                <span>
                  This workflow is paused.{" "}
                  {node.data.triggerKind === "manual"
                    ? "The Run button still starts it by hand."
                    : "This trigger starts no runs; turn the workflow on in the header, or press Run to start one anyway."}
                </span>
              </div>
            )}
            <div className="space-y-1.5">
              <label className="block font-medium text-sm" htmlFor="node-trigger-kind">
                Trigger
              </label>
              <Select
                items={TRIGGER_OPTIONS}
                onValueChange={(value) => {
                  if (typeof value === "string" && value !== node.data.triggerKind) {
                    changeTriggerKind(value as WorkflowTriggerKind);
                  }
                }}
                value={node.data.triggerKind}
              >
                <SelectTrigger className="w-full" id="node-trigger-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRIGGER_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-muted-foreground text-xs">
                {describeWorkflowTrigger(triggerConfigOfData(node.data))}. The nodes wired after
                the trigger start right away.
              </p>
            </div>

            {node.data.triggerKind === "schedule" && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-schedule-every">
                    Run every
                  </label>
                  <div className="flex gap-2">
                    <Input
                      className="w-24"
                      id="node-schedule-every"
                      min={1}
                      onChange={(event) => {
                        const amount = Number(event.currentTarget.value);
                        if (!Number.isFinite(amount)) return;
                        const minutes = Math.round(amount * INTERVAL_UNIT_MINUTES[intervalUnit]);
                        onUpdate({
                          scheduleEveryMinutes: Math.min(
                            MAX_SCHEDULE_INTERVAL_MINUTES,
                            Math.max(1, minutes || 1)
                          ),
                        });
                      }}
                      type="number"
                      value={
                        Math.round(
                          (node.data.scheduleEveryMinutes / INTERVAL_UNIT_MINUTES[intervalUnit]) *
                            100
                        ) / 100
                      }
                    />
                    <Select
                      items={INTERVAL_UNITS}
                      onValueChange={(value) => {
                        if (typeof value === "string") {
                          setIntervalUnit(value as IntervalUnit);
                        }
                      }}
                      value={intervalUnit}
                    >
                      <SelectTrigger className="flex-1" id="node-schedule-unit">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {INTERVAL_UNITS.map((unit) => (
                          <SelectItem key={unit.value} value={unit.value}>
                            {unit.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <p className="text-muted-foreground text-xs">
                    {formatScheduleInterval(node.data.scheduleEveryMinutes)}
                    {triggerInfo.nextRunAt && triggerInfo.kind === "schedule" && (
                      <>
                        {" · "}next run{" "}
                        <time
                          dateTime={triggerInfo.nextRunAt}
                          title={fullDate(triggerInfo.nextRunAt)}
                        >
                          {timeUntil(triggerInfo.nextRunAt)}
                        </time>
                      </>
                    )}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-schedule-start">
                    First run <span className="font-normal text-muted-foreground">(optional)</span>
                  </label>
                  <Input
                    id="node-schedule-start"
                    onChange={(event) => onUpdate({ scheduleStartAt: event.currentTarget.value })}
                    type="datetime-local"
                    value={node.data.scheduleStartAt}
                  />
                  <p className="text-muted-foreground text-xs">
                    Anchors the interval, e.g. 09:00 every day. Leave it empty to start one
                    interval after saving.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-schedule-parallel">
                    Parallel runs
                  </label>
                  <Select
                    items={PARALLEL_OPTIONS}
                    onValueChange={(value) => {
                      if (value === "allow") onUpdate({ scheduleOverlap: "allow" });
                      else if (node.data.scheduleOverlap === "allow") {
                        onUpdate({ scheduleOverlap: DEFAULT_SCHEDULE_OVERLAP });
                      }
                    }}
                    value={node.data.scheduleOverlap === "allow" ? "allow" : "block"}
                  >
                    <SelectTrigger className="w-full" id="node-schedule-parallel">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PARALLEL_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {node.data.scheduleOverlap === "allow" && (
                    <p className="text-muted-foreground text-xs">{OVERLAP_HINTS.allow}</p>
                  )}
                </div>
                {node.data.scheduleOverlap !== "allow" && (
                  <div className="space-y-1.5">
                    <label className="block font-medium text-sm" htmlFor="node-schedule-blocked">
                      If a run is still going
                    </label>
                    <Select
                      items={BLOCKED_RUN_OPTIONS}
                      onValueChange={(value) => {
                        if (typeof value === "string") {
                          onUpdate({ scheduleOverlap: value as WorkflowScheduleOverlap });
                        }
                      }}
                      value={node.data.scheduleOverlap}
                    >
                      <SelectTrigger className="w-full" id="node-schedule-blocked">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {BLOCKED_RUN_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="text-muted-foreground text-xs">
                      {OVERLAP_HINTS[node.data.scheduleOverlap]} A run someone started with Run
                      counts too; pressing Run is never blocked.
                    </p>
                  </div>
                )}
              </div>
            )}

            {node.data.triggerKind === "webhook" && (
              <div className="space-y-3">
                <p className="text-muted-foreground text-xs">
                  Anyone who has the link can start a run by POSTing to it. The link is shown
                  once, when it is created or rotated.
                </p>
                {triggerInfo.webhook.configured ? (
                  <div className="space-y-2 rounded-md border bg-muted/40 px-3 py-2.5">
                    <p className="flex items-center gap-1.5 font-medium text-xs">
                      <CheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                      Webhook link active
                    </p>
                    <p className="text-muted-foreground text-xs">
                      Secret {triggerInfo.webhook.hint}…
                      {triggerInfo.webhook.createdAt &&
                        ` · created ${fullDate(triggerInfo.webhook.createdAt)}`}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        disabled={webhookBusy}
                        onClick={onCreateWebhook}
                        size="sm"
                        variant="outline"
                      >
                        {webhookBusy ? "Working…" : "Rotate link"}
                      </Button>
                      <Button
                        className="text-destructive hover:text-destructive"
                        disabled={webhookBusy}
                        onClick={onRevokeWebhook}
                        size="sm"
                        variant="ghost"
                      >
                        Revoke
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button disabled={webhookBusy} onClick={onCreateWebhook} size="sm">
                    {webhookBusy ? "Creating…" : "Create webhook link"}
                  </Button>
                )}
                <p className="text-muted-foreground text-xs">
                  Endpoint: <code className="font-mono">{triggerInfo.webhook.path}</code> — the
                  secret is the last path segment, or send it as{" "}
                  <code className="font-mono">Authorization: Bearer …</code>.
                </p>
              </div>
            )}

            {node.data.triggerKind === "task_event" && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-task-event">
                    When
                  </label>
                  <Select
                    items={TASK_EVENT_OPTIONS}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        onUpdate({
                          taskEvent: { ...node.data.taskEvent, on: value as WorkflowTaskEventKind },
                        });
                      }
                    }}
                    value={node.data.taskEvent.on}
                  >
                    <SelectTrigger className="w-full" id="node-task-event">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TASK_EVENT_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {node.data.taskEvent.on === "status_changed" && (
                  <div className="space-y-1.5">
                    <label className="block font-medium text-sm" htmlFor="node-task-status">
                      To status
                    </label>
                    <TaskStatusPicker
                      anyLabel="Any status"
                      onChange={(toStatus) =>
                        onUpdate({ taskEvent: { ...node.data.taskEvent, toStatus } })
                      }
                      value={node.data.taskEvent.toStatus}
                    />
                  </div>
                )}

                {node.data.taskEvent.on === "comment_added" && (
                  <div className="space-y-1.5">
                    <label className="block font-medium text-sm" htmlFor="node-task-comment">
                      Comment by
                    </label>
                    <Select
                      items={COMMENT_BY_OPTIONS}
                      onValueChange={(value) => {
                        if (typeof value === "string") {
                          onUpdate({
                            taskEvent: {
                              ...node.data.taskEvent,
                              commentBy: value as "any" | "user" | "agent",
                            },
                          });
                        }
                      }}
                      value={node.data.taskEvent.commentBy}
                    >
                      <SelectTrigger className="w-full" id="node-task-comment">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {COMMENT_BY_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {node.data.taskEvent.on === "assigned" && (
                  <div className="space-y-1.5">
                    <label className="block font-medium text-sm" htmlFor="node-task-assignee">
                      Assigned to
                    </label>
                    <Select
                      items={[
                        { value: "any", label: "Anyone" },
                        ...(members ?? []).map((member) => ({
                          value: member.userId,
                          label: member.name,
                        })),
                        ...(assigneeMissing
                          ? [{ value: node.data.taskEvent.toUserId, label: "Former member" }]
                          : []),
                      ]}
                      onValueChange={(value) => {
                        if (typeof value !== "string") return;
                        onUpdate({
                          taskEvent: {
                            ...node.data.taskEvent,
                            toUserId: value === "any" ? "" : value,
                          },
                        });
                      }}
                      value={node.data.taskEvent.toUserId || "any"}
                    >
                      <SelectTrigger className="w-full" id="node-task-assignee">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="any">Anyone</SelectItem>
                        {(members ?? []).map((member) => (
                          <SelectItem key={member.userId} value={member.userId}>
                            {member.name}
                          </SelectItem>
                        ))}
                        {assigneeMissing && (
                          <SelectItem value={node.data.taskEvent.toUserId}>Former member</SelectItem>
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {node.data.taskEvent.on === "priority_changed" && (
                  <div className="space-y-1.5">
                    <label className="block font-medium text-sm" htmlFor="node-task-priority">
                      To priority
                    </label>
                    <Select
                      items={[
                        { value: "any", label: "Any priority" },
                        ...TASK_PRIORITIES.map((priority) => ({
                          value: priority,
                          label: TASK_PRIORITY_LABELS[priority],
                        })),
                      ]}
                      onValueChange={(value) => {
                        if (typeof value !== "string") return;
                        onUpdate({
                          taskEvent: {
                            ...node.data.taskEvent,
                            toPriority: (value === "any" ? "" : value) as TaskPriority | "",
                          },
                        });
                      }}
                      value={node.data.taskEvent.toPriority || "any"}
                    >
                      <SelectTrigger className="w-full" id="node-task-priority">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="any">Any priority</SelectItem>
                        {TASK_PRIORITIES.map((priority) => (
                          <SelectItem key={priority} value={priority}>
                            {TASK_PRIORITY_LABELS[priority]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {node.data.taskEvent.on === "label_added" && (
                  <div className="space-y-1.5">
                    <label className="block font-medium text-sm" htmlFor="node-task-label">
                      Label
                    </label>
                    <Select
                      items={[
                        { value: "any", label: "Any label" },
                        ...(taskLabels ?? []).map((label) => ({ value: label.id, label: label.name })),
                        ...(node.data.taskEvent.labelId &&
                        taskLabels &&
                        !taskLabels.some((label) => label.id === node.data.taskEvent.labelId)
                          ? [{ value: node.data.taskEvent.labelId, label: "Deleted label" }]
                          : []),
                      ]}
                      onValueChange={(value) => {
                        if (typeof value !== "string") return;
                        onUpdate({
                          taskEvent: {
                            ...node.data.taskEvent,
                            labelId: value === "any" ? "" : value,
                          },
                        });
                      }}
                      value={node.data.taskEvent.labelId || "any"}
                    >
                      <SelectTrigger className="w-full" id="node-task-label">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="any">Any label</SelectItem>
                        {(taskLabels ?? []).map((label) => (
                          <SelectItem key={label.id} value={label.id}>
                            <LabelDot color={label.color} />
                            {label.name}
                          </SelectItem>
                        ))}
                        {node.data.taskEvent.labelId &&
                          taskLabels &&
                          !taskLabels.some((label) => label.id === node.data.taskEvent.labelId) && (
                            <SelectItem value={node.data.taskEvent.labelId}>Deleted label</SelectItem>
                          )}
                      </SelectContent>
                    </Select>
                    {taskLabels?.length === 0 && (
                      <p className="text-muted-foreground text-xs">
                        This workspace has no labels yet: create them from the tasks board.
                      </p>
                    )}
                  </div>
                )}

                <p className="text-muted-foreground text-xs">
                  Runs for any task on this workspace&apos;s board. The event, the task and who
                  changed it are passed to the nodes as the trigger&apos;s output.
                </p>
              </div>
            )}

            {node.data.triggerKind === "session_event" && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-session-event">
                    When
                  </label>
                  <Select
                    items={SESSION_EVENT_OPTIONS}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        onUpdate({
                          sessionEvent: {
                            ...node.data.sessionEvent,
                            on: value as WorkflowSessionEventKind,
                          },
                        });
                      }
                    }}
                    value={node.data.sessionEvent.on}
                  >
                    <SelectTrigger className="w-full" id="node-session-event">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SESSION_EVENT_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {node.data.sessionEvent.on === "run_finished" && (
                  <div className="space-y-1.5">
                    <label className="block font-medium text-sm" htmlFor="node-run-outcome">
                      Run outcome
                    </label>
                    <Select
                      items={[
                        { value: "any", label: "Any outcome" },
                        ...RUN_OUTCOME_OPTIONS.map((option) => ({
                          value: option.value as string,
                          label: option.label,
                        })),
                      ]}
                      onValueChange={(value) => {
                        if (typeof value !== "string") return;
                        onUpdate({
                          sessionEvent: {
                            ...node.data.sessionEvent,
                            runOutcome: (value === "any" ? "" : value) as
                              | WorkflowSessionRunOutcome
                              | "",
                          },
                        });
                      }}
                      value={node.data.sessionEvent.runOutcome || "any"}
                    >
                      <SelectTrigger className="w-full" id="node-run-outcome">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="any">Any outcome</SelectItem>
                        {RUN_OUTCOME_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                <p className="text-muted-foreground text-xs">
                  Runs for any member&apos;s chat session in this workspace. The event and the
                  session are passed to the nodes as the trigger&apos;s output.
                </p>
              </div>
            )}

            <div className="space-y-1.5">
              <label className="block font-medium text-sm" htmlFor="workflow-description">
                Description
              </label>
              <Textarea
                id="workflow-description"
                maxLength={MAX_WORKFLOW_DESCRIPTION_CHARS}
                onChange={(event) => onDescription(event.currentTarget.value)}
                placeholder="What does this workflow do?"
                rows={4}
                value={description}
              />
              <p className="text-muted-foreground text-xs">Shown in the workflows list.</p>
            </div>
          </>
        ) : output ? (
          <>
            <div className="space-y-1.5">
              <label className="block font-medium text-sm" htmlFor="node-output-type">
                Output
              </label>
              <Select
                items={OUTPUT_TYPE_OPTIONS}
                onValueChange={(value) => {
                  if (typeof value === "string" && value !== node.data.outputType) {
                    changeOutputType(value as WorkflowOutputType);
                  }
                }}
                value={node.data.outputType}
              >
                <SelectTrigger className="w-full" id="node-output-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {OUTPUT_TYPE_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-muted-foreground text-xs">
                {describeWorkflowOutput(outputConfigOfData(node.data))}. It runs in the
                backend when its turn comes, and what it delivered is its output.
              </p>
            </div>

            {node.data.outputType === "notification" ? (
              <>
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-notification-title">
                    Title
                  </label>
                  <Input
                    id="node-notification-title"
                    maxLength={MAX_WORKFLOW_OUTPUT_TITLE_CHARS}
                    onChange={(event) =>
                      onUpdate({ notificationTitle: event.currentTarget.value })
                    }
                    placeholder="What happened?"
                    value={node.data.notificationTitle}
                  />
                  {titleIssues.length > 0 && (
                    <ul className="space-y-1">
                      {titleIssues.map((issue) => (
                        <li
                          className="flex gap-1.5 text-destructive text-xs"
                          key={`${issue.start}-${issue.text}`}
                        >
                          <CircleAlertIcon className="mt-px size-3.5 shrink-0" />
                          <span>
                            <code className="rounded bg-destructive/10 px-1 font-mono text-[11px]">
                              {issue.text}
                            </code>{" "}
                            can&apos;t be read here: {issue.message}.
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-notification-body">
                    Body <span className="font-normal text-muted-foreground">(optional)</span>
                  </label>
                  <PromptEditor
                    id="node-notification-body"
                    issues={bodyIssues}
                    maxLength={MAX_WORKFLOW_OUTPUT_BODY_CHARS}
                    onChange={(notificationBody) => onUpdate({ notificationBody })}
                    placeholder="What should the notification say? Type {{ to use an earlier node's output."
                    sources={sources}
                    value={node.data.notificationBody}
                  />
                </div>
                <p className="text-muted-foreground text-xs">
                  An unread item lands in every member&apos;s inbox when the node runs.
                </p>
              </>
            ) : (
              <>
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-webhook-url">
                    URL
                  </label>
                  <Input
                    id="node-webhook-url"
                    maxLength={MAX_WORKFLOW_OUTPUT_URL_CHARS}
                    onChange={(event) => onUpdate({ webhookUrl: event.currentTarget.value })}
                    placeholder="https://hooks.example.com/…"
                    value={node.data.webhookUrl}
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-webhook-method">
                    Method
                  </label>
                  <Select
                    items={WEBHOOK_METHOD_OPTIONS}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        onUpdate({ webhookMethod: value as WorkflowOutputWebhookMethod });
                      }
                    }}
                    value={node.data.webhookMethod}
                  >
                    <SelectTrigger className="w-full" id="node-webhook-method">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {WEBHOOK_METHOD_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-webhook-key">
                    API key <span className="font-normal text-muted-foreground">(optional)</span>
                  </label>
                  <Input
                    autoComplete="off"
                    id="node-webhook-key"
                    maxLength={MAX_WORKFLOW_OUTPUT_API_KEY_CHARS}
                    onChange={(event) => onUpdate({ webhookApiKey: event.currentTarget.value })}
                    placeholder="Bearer token for the call"
                    value={node.data.webhookApiKey}
                  />
                  <p className="text-muted-foreground text-xs">
                    Sent as{" "}
                    <code className="font-mono">Authorization: Bearer …</code>. Stored with the
                    workflow&apos;s graph, like every other field.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label className="block font-medium text-sm" htmlFor="node-webhook-body">
                    Body <span className="font-normal text-muted-foreground">(optional)</span>
                  </label>
                  <PromptEditor
                    id="node-webhook-body"
                    issues={bodyIssues}
                    maxLength={MAX_WORKFLOW_OUTPUT_BODY_CHARS}
                    onChange={(webhookBody) => onUpdate({ webhookBody })}
                    placeholder="JSON or plain text to send. Type {{ to use an earlier node's output."
                    sources={sources}
                    value={node.data.webhookBody}
                  />
                </div>
                <p className="text-muted-foreground text-xs">
                  Called with a 10-second timeout; an answer outside 200–299 fails the node, and
                  a capped excerpt of the answer becomes its output.
                </p>
              </>
            )}

            <Separator />

            <Button
              className="text-destructive hover:text-destructive"
              onClick={onDelete}
              size="sm"
              title="Delete this node (its neighbours are wired together)"
              variant="ghost"
            >
              <Trash2Icon />
              Delete node
            </Button>
          </>
        ) : (
          <>
            <div className="space-y-1.5">
              <label className="block font-medium text-sm" htmlFor="node-agent">
                Agent
              </label>
              <Select
                items={items}
                onValueChange={(value) => {
                  if (typeof value === "string") onPickAgent(value);
                }}
                value={node.data.agentId || null}
              >
                <SelectTrigger className="w-full" id="node-agent">
                  <SelectValue placeholder="Pick an agent" />
                </SelectTrigger>
                <SelectContent>
                  {agents.map((agent) => (
                    <SelectItem key={agent.id} value={agent.id}>
                      {agent.name} ({agent.role})
                    </SelectItem>
                  ))}
                  {missing && (
                    <SelectItem disabled key={node.data.agentId} value={node.data.agentId}>
                      Missing agent
                    </SelectItem>
                  )}
                </SelectContent>
              </Select>
              {missing && (
                <p className="text-amber-700 text-xs dark:text-amber-400">
                  This agent isn&apos;t one of {executorName ?? "the executor's"} agents any more. Pick
                  another one.
                </p>
              )}
              {executorName === null ? (
                <p className="text-muted-foreground text-xs">
                  Nobody runs this workflow yet: take it over to pick from your agents.
                </p>
              ) : (
                !agents.length && (
                  <p className="text-muted-foreground text-xs">
                    {executorName === "your" ? (
                      <>
                        You have no agents yet.{" "}
                        <Link className="underline underline-offset-4" href={workspaceHref(workspace, "/agents")}>
                          Add one
                        </Link>
                        .
                      </>
                    ) : (
                      <>The workflow runs as its executor, and they have no agents yet.</>
                    )}
                  </p>
                )
              )}
            </div>

            <div className="space-y-1.5">
              <label className="block font-medium text-sm" htmlFor="node-prompt">
                Prompt
              </label>
              <PromptEditor
                id="node-prompt"
                issues={issues}
                maxLength={MAX_WORKFLOW_PROMPT_CHARS}
                onChange={(prompt) => onUpdate({ prompt })}
                placeholder="What should the agent do here? Type {{ to use an earlier node's output."
                sources={sources}
                value={node.data.prompt}
              />
            </div>

            <Separator />

            <Button
              className="text-destructive hover:text-destructive"
              onClick={onDelete}
              size="sm"
              title="Delete this node (its neighbours are wired together)"
              variant="ghost"
            >
              <Trash2Icon />
              Delete node
            </Button>
          </>
        )}
      </div>
    </aside>
  );
}

/** A status picker with an "any" choice, for a task-event filter. */
function TaskStatusPicker({
  value,
  onChange,
  anyLabel,
}: {
  value: TaskStatus | "";
  onChange: (value: TaskStatus | "") => void;
  anyLabel: string;
}) {
  return (
    <Select
      items={[
        { value: "any", label: anyLabel },
        ...TASK_STATUSES.map((status) => ({ value: status, label: TASK_STATUS_LABELS[status] })),
      ]}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next === "any" ? "" : (next as TaskStatus));
      }}
      value={value || "any"}
    >
      <SelectTrigger className="w-full" id="node-task-status">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="any">{anyLabel}</SelectItem>
        {TASK_STATUSES.map((status) => (
          <SelectItem key={status} value={status}>
            {TASK_STATUS_LABELS[status]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Pick another workspace member to ask to take the workflow over. They still
 * have to accept it themselves (docs/user-ownership.md §5).
 */
function HandoverDialog({
  members,
  executorName,
  busy,
  onPick,
  onClose,
}: {
  members: WorkspaceMember[];
  /** Who runs the workflow until the handover is accepted: "you" or a name. */
  executorName: string | null;
  busy: boolean;
  onPick: (memberId: string) => void;
  onClose: () => void;
}) {
  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Hand over this workflow</DialogTitle>
        <DialogDescription>
          Ask another member to take this workflow over. It keeps running as{" "}
          {executorName ?? "nobody"} until they accept; then it runs as them, with their agents and
          model secrets.
        </DialogDescription>
      </DialogHeader>
      {members.length ? (
        <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
          {members.map((member) => (
            <li key={member.userId}>
              <button
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60 disabled:opacity-50"
                disabled={busy}
                onClick={() => onPick(member.userId)}
                type="button"
              >
                <MemberAvatar
                  member={{ id: member.userId, name: member.name, avatarUrl: member.avatarUrl }}
                  size="sm"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{member.name}</span>
                  <span className="block truncate text-muted-foreground text-xs">
                    {member.email}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground text-sm">
          There&apos;s nobody else in this workspace to hand it to.
        </p>
      )}
      <DialogFooter>
        <Button disabled={busy} onClick={onClose} type="button" variant="outline">
          Cancel
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

/**
 * The one-time view of a freshly created webhook link. The secret is not
 * stored anywhere after this: closing the dialog without copying it means
 * rotating the link.
 */
function WebhookLinkDialog({
  webhook,
  onClose,
}: {
  webhook: WorkflowWebhookSecret;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<"url" | "secret" | null>(null);
  const url =
    typeof window === "undefined"
      ? `${webhook.path}/${webhook.secret}`
      : `${window.location.origin}${webhook.path}/${webhook.secret}`;

  const copy = async (what: "url" | "secret") => {
    try {
      await navigator.clipboard.writeText(what === "url" ? url : webhook.secret);
      setCopied(what);
      setTimeout(() => setCopied(null), 1_500);
    } catch {
      // Clipboard refused (insecure origin); the value is still visible.
    }
  };

  return (
    <DialogContent className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Webhook link created</DialogTitle>
        <DialogDescription>
          Copy it now — the secret is shown only once. If you lose it, rotate the link to get a
          new one; the old link stops working.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label className="block font-medium text-sm" htmlFor="webhook-url">
            Link
          </label>
          <div className="flex gap-2">
            <Input
              className="font-mono text-xs"
              id="webhook-url"
              onFocus={(event) => event.currentTarget.select()}
              readOnly
              value={url}
            />
            <Button onClick={() => void copy("url")} size="icon" title="Copy the link" variant="outline">
              {copied === "url" ? <CheckIcon /> : <CopyIcon />}
            </Button>
          </div>
          <p className="text-muted-foreground text-xs">
            POST any JSON body to it to start a run. The body and its headers become the
            trigger&apos;s output.
          </p>
        </div>
        <div className="space-y-1.5">
          <label className="block font-medium text-sm" htmlFor="webhook-secret">
            Secret
          </label>
          <div className="flex gap-2">
            <Input
              className="font-mono text-xs"
              id="webhook-secret"
              onFocus={(event) => event.currentTarget.select()}
              readOnly
              value={webhook.secret}
            />
            <Button
              onClick={() => void copy("secret")}
              size="icon"
              title="Copy the secret"
              variant="outline"
            >
              {copied === "secret" ? <CheckIcon /> : <CopyIcon />}
            </Button>
          </div>
          <p className="text-muted-foreground text-xs">
            Prefer keeping it out of URLs? POST to{" "}
            <code className="font-mono">{webhook.path}</code> with{" "}
            <code className="font-mono">Authorization: Bearer …</code> instead.
          </p>
        </div>
      </div>
      <DialogFooter>
        <Button onClick={onClose}>Done</Button>
      </DialogFooter>
    </DialogContent>
  );
}
