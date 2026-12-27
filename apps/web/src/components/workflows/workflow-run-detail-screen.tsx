import { ReactFlowProvider } from "@xyflow/react";
import {
  BotIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";

import { MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { workflowsApi } from "@/lib/workflows/client";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import {
  isWorkflowTriggerKind,
  type WorkflowGraph,
  type WorkflowLogEntry,
  type WorkflowNodeRun,
  type WorkflowOutputType,
  type WorkflowRunSummary,
} from "@apex/protocol/workflows";

import { PageHeader } from "../page-header";
import { type FlowNode, toFlow } from "./graph/model";
import {
  type CanvasNodeState,
  OUTPUT_META,
  TRIGGER_META,
  WorkflowCanvas,
} from "./graph/workflow-canvas";
import {
  clockTime,
  formatDuration,
  fullDate,
  messageOf,
  NODE_STATUS_META,
  RunStatusBadge,
  RunTriggerBadge,
  useNow,
} from "./shared";

/** How often the run refreshes while it is going. */
const POLL_MS = 2_500;
/** Log lines kept on screen; the API returns at most this many per request. */
const MAX_LOGS = 500;
/** Inputs and outputs longer than this start folded. */
const LONG_TEXT = 1_200;

type LoadState = "loading" | "ready" | "not-found" | "error";

/** Appends new log lines, skipping any the screen already has. */
function appendLogs(current: WorkflowLogEntry[], incoming: WorkflowLogEntry[]) {
  const last = current.at(-1)?.id ?? 0;
  const fresh = incoming.filter((entry) => entry.id > last);
  if (!fresh.length) return current;
  return [...current, ...fresh].slice(-MAX_LOGS);
}

/** The node worth showing when none is picked: running, failed, then the last one done. */
function focusOf(nodes: WorkflowNodeRun[]): string | null {
  const running = nodes.find((node) => node.status === "running");
  if (running) return running.nodeId;
  const failed = nodes.find((node) => node.status === "failed");
  if (failed) return failed.nodeId;
  const done = nodes
    .filter(
      (node) =>
        !isWorkflowTriggerKind(node.kind) && node.finishedAt && node.status === "completed"
    )
    .sort((a, b) => Date.parse(b.finishedAt!) - Date.parse(a.finishedAt!))[0];
  return done?.nodeId ?? nodes[0]?.nodeId ?? null;
}

export function WorkflowRunDetailScreen({
  workflowId,
  runId,
}: {
  workflowId: string;
  runId: string;
}) {
  const workspace = useWorkspaceSlug();
  const [run, setRun] = useState<WorkflowRunSummary | null>(null);
  const [graph, setGraph] = useState<WorkflowGraph | null>(null);
  const [nodes, setNodes] = useState<WorkflowNodeRun[]>([]);
  const [logs, setLogs] = useState<WorkflowLogEntry[]>([]);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  /** A refresh failed; what is on screen is the last good copy. */
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const loadedRef = useRef(false);
  const logBoxRef = useRef<HTMLDivElement>(null);
  const lastLogId = logs.length ? logs[logs.length - 1].id : null;
  const lastLogIdRef = useRef<number | null>(lastLogId);
  const running = run?.status === "running";
  const now = useNow();

  useEffect(() => {
    lastLogIdRef.current = lastLogId;
  }, [lastLogId]);

  // (Re)load the whole run: graph, nodes, logs and status.
  useEffect(() => {
    let cancelled = false;
    workflowsApi.getRun(workspace, workflowId, runId).then(
      (detail) => {
        if (cancelled) return;
        setRun(detail.run);
        setGraph((current) => current ?? detail.graph);
        setNodes(detail.nodes);
        setLogs(detail.logs.slice(-MAX_LOGS));
        setLoadState("ready");
        setError(null);
        loadedRef.current = true;
      },
      (err) => {
        if (cancelled) return;
        if (!loadedRef.current) {
          setLoadState(err instanceof ApiError && err.status === 404 ? "not-found" : "error");
        }
        setError(messageOf(err, "Couldn't refresh the run"));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace, workflowId, runId, reloadKey]);

  // Poll while the run is going: the nodes and status change, and only the
  // newer log lines are fetched.
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      try {
        const detail = await workflowsApi.getRun(workspace, workflowId, runId, lastLogIdRef.current);
        if (!cancelled) {
          setRun(detail.run);
          setNodes(detail.nodes);
          setLogs((current) => appendLogs(current, detail.logs));
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(messageOf(err, "Couldn't refresh the run"));
      } finally {
        inFlight = false;
      }
      if (!cancelled && !document.hidden) timer = setTimeout(tick, POLL_MS);
    };
    timer = setTimeout(tick, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [workspace, workflowId, runId, running, reloadKey]);

  // Catch up right away when the tab comes back.
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) setReloadKey((key) => key + 1);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Follow the newest log line while the run writes more.
  useEffect(() => {
    if (!running) return;
    const box = logBoxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [logs.length, running]);

  const cancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    setError(null);
    try {
      setRun(await workflowsApi.cancelRun(workspace, workflowId, runId));
      // Keep following it until the run and its nodes settle.
      setReloadKey((key) => key + 1);
    } catch (err) {
      setError(messageOf(err, "Couldn't cancel the run"));
    } finally {
      setCancelling(false);
    }
  };

  const refresh = () => setReloadKey((key) => key + 1);

  const title = (
    <span className="flex min-w-0 items-center gap-1.5">
      <Link
        className="shrink-0 text-muted-foreground hover:text-foreground"
        href={workspaceHref(workspace, `/workflows/${workflowId}/runs`)}
      >
        ← Runs
      </Link>
      <span className="text-muted-foreground">·</span>
      {run ? <RunStatusBadge status={run.status} /> : <span>Run</span>}
      {run && <RunTriggerBadge trigger={run.trigger} />}
      {run && (
        <>
          <time
            className="hidden truncate text-muted-foreground text-xs sm:inline"
            dateTime={run.startedAt}
            title={`Started ${fullDate(run.startedAt)}`}
          >
            Started {fullDate(run.startedAt)}
          </time>
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
            {run.finishedAt
              ? formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt))
              : now !== null
                ? `${formatDuration(now - Date.parse(run.startedAt))} so far`
                : null}
          </span>
        </>
      )}
    </span>
  );

  if (loadState === "not-found" || loadState === "error") {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <PageHeader title={title} />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="font-medium">
            {loadState === "not-found" ? "Run not found" : "Couldn't load the run"}
          </p>
          <p className="text-muted-foreground text-sm">
            {loadState === "not-found"
              ? "It may belong to a workflow that was deleted."
              : "Check that the API is reachable and try again."}
          </p>
          <Link className="text-sm underline-offset-4 hover:underline" href={workspaceHref(workspace, "/workflows")}>
            Back to Workflows
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title={title}>
        <Link
          className="hidden text-muted-foreground text-xs underline-offset-4 hover:text-foreground hover:underline sm:inline"
          href={workspaceHref(workspace, `/workflows/${workflowId}`)}
        >
          Edit workflow
        </Link>
        {running && (
          <Button disabled={cancelling} onClick={cancel} size="sm" variant="outline">
            {cancelling ? "Cancelling…" : "Cancel"}
          </Button>
        )}
        <Button onClick={refresh} size="sm" variant="outline">
          <RefreshCwIcon />
          Refresh
        </Button>
      </PageHeader>

      {run?.error && (
        <div
          className="flex items-start gap-2 border-b bg-destructive/5 px-4 py-2 text-destructive text-sm"
          role="alert"
        >
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
          <span className="whitespace-pre-wrap">{run.error}</span>
        </div>
      )}
      {error && (
        <p className="border-b bg-muted/40 px-4 py-1.5 text-muted-foreground text-xs" role="status">
          Couldn&apos;t refresh the run: {error}
        </p>
      )}

      {!run || !graph ? (
        <p className="px-4 py-6 text-muted-foreground text-sm">Loading the run…</p>
      ) : (
        <ReactFlowProvider>
          <RunView
            graph={graph}
            logBoxRef={logBoxRef}
            logs={logs}
            nodes={nodes}
            now={now}
          />
        </ReactFlowProvider>
      )}
    </main>
  );
}

function RunView({
  graph,
  nodes,
  logs,
  now,
  logBoxRef,
}: {
  graph: WorkflowGraph;
  nodes: WorkflowNodeRun[];
  logs: WorkflowLogEntry[];
  now: number | null;
  logBoxRef: RefObject<HTMLDivElement | null>;
}) {
  const [flowNodes, setFlowNodes] = useState<FlowNode[]>(() => toFlow(graph).nodes);
  const flowEdges = useMemo(() => toFlow(graph).edges, [graph]);
  const picked = flowNodes.find((node) => node.selected)?.id ?? null;
  const focusId = picked ?? focusOf(nodes);
  const focused = nodes.find((node) => node.nodeId === focusId) ?? null;
  // The template each node's `input` renders from, for the fallback view, and
  // the output type of every output node.
  const templates = useMemo(
    () =>
      new Map(
        graph.nodes.map((node) => {
          if (node.config.kind === "agent") return [node.id, node.config.prompt] as const;
          if (node.config.kind === "output") {
            return [
              node.id,
              node.config.type === "notification"
                ? [node.config.title, node.config.body].filter(Boolean).join("\n\n")
                : node.config.body,
            ] as const;
          }
          return [node.id, ""] as const;
        })
      ),
    [graph]
  );
  const outputTypes = useMemo(
    () =>
      new Map(
        graph.nodes.map((node) => [
          node.id,
          node.config.kind === "output" ? node.config.type : null,
        ])
      ),
    [graph]
  );

  const nodeState = useMemo(() => {
    const state = new Map<string, CanvasNodeState>();
    for (const node of nodes) state.set(node.nodeId, { run: node });
    return state;
  }, [nodes]);

  const pick = (id: string) =>
    setFlowNodes((current) =>
      current.map((node) =>
        node.selected === (node.id === id) ? node : { ...node, selected: node.id === id }
      )
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="relative min-h-64 flex-1 bg-muted/20">
          <WorkflowCanvas
            edges={flowEdges}
            mode="run"
            nodeState={nodeState}
            nodes={flowNodes}
            now={now}
            onNodesChange={(changes) => setFlowNodes((current) => changes.applyTo(current))}
          />
        </div>

        <section aria-labelledby="run-logs" className="flex h-52 shrink-0 flex-col border-t">
          <h2
            className="flex items-center gap-2 border-b px-4 py-2 font-medium text-xs"
            id="run-logs"
          >
            Logs
            <span className="text-muted-foreground tabular-nums">{logs.length}</span>
          </h2>
          <div
            className="min-h-0 flex-1 overflow-y-auto px-4 py-2 font-mono text-[11px] leading-relaxed"
            ref={logBoxRef}
          >
            {logs.length ? (
              logs.map((entry) => {
                const nodeName = entry.nodeId
                  ? (nodes.find((node) => node.nodeId === entry.nodeId)?.name ?? null)
                  : null;
                return (
                  <p
                    className={cn(
                      "whitespace-pre-wrap break-words",
                      entry.level === "error" ? "text-destructive" : "text-foreground/90"
                    )}
                    key={entry.id}
                    title={fullDate(entry.at)}
                  >
                    <span className="text-muted-foreground">[{clockTime(entry.at)}]</span>{" "}
                    {nodeName && entry.nodeId && (
                      <button
                        className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                        onClick={() => pick(entry.nodeId!)}
                        type="button"
                      >
                        {nodeName}:
                      </button>
                    )}{" "}
                    {entry.message}
                  </p>
                );
              })
            ) : (
              <p className="text-muted-foreground">No log lines yet.</p>
            )}
          </div>
        </section>
      </div>

      <aside
        aria-label="Node details"
        className="flex max-h-[60%] w-full shrink-0 flex-col overflow-y-auto border-t md:max-h-none md:w-96 md:border-t-0 xl:w-[28rem] md:border-l"
      >
        {focused ? (
          <NodeRunDetail
            key={focused.nodeId}
            node={focused}
            now={now}
            outputType={outputTypes.get(focused.nodeId) ?? null}
            template={templates.get(focused.nodeId) ?? ""}
          />
        ) : (
          <p className="p-4 text-muted-foreground text-sm">Pick a node to see what it did.</p>
        )}

        <div className="mt-auto border-t p-2">
          <p className="px-2 pt-1 pb-1.5 font-medium text-[11px] text-muted-foreground">
            All nodes
          </p>
          <ul>
            {nodes.map((node) => {
              const meta = NODE_STATUS_META[node.status];
              return (
                <li key={node.nodeId}>
                  <button
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                      node.nodeId === focusId ? "bg-muted" : "hover:bg-muted/50"
                    )}
                    onClick={() => pick(node.nodeId)}
                    type="button"
                  >
                    <span className={cn("shrink-0 [&>svg]:size-3.5", meta.className)}>
                      {meta.icon}
                    </span>
                    <span className="truncate">{node.name}</span>
                    <span className="ml-auto shrink-0 text-muted-foreground text-xs">
                      {meta.label}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </aside>
    </div>
  );
}

/** Long text, folded to a few lines until expanded. */
function Foldable({
  text,
  children,
  label,
}: {
  text: string;
  children: ReactNode;
  label: string;
}) {
  const long = text.length > LONG_TEXT;
  const [open, setOpen] = useState(!long);
  return (
    <div className="space-y-1">
      <div
        className={cn(
          "relative overflow-hidden",
          !open && "max-h-48 [mask-image:linear-gradient(to_bottom,black_60%,transparent)]"
        )}
      >
        {children}
      </div>
      {long && (
        <Button
          aria-expanded={open}
          className="h-auto px-1 py-0.5 text-muted-foreground text-xs"
          onClick={() => setOpen((value) => !value)}
          size="sm"
          variant="ghost"
        >
          <ChevronDownIcon className={cn("transition-transform", open && "rotate-180")} />
          {open ? `Fold the ${label}` : `Show the whole ${label}`}
        </Button>
      )}
    </div>
  );
}

function NodeRunDetail({
  node,
  now,
  template,
  outputType,
}: {
  node: WorkflowNodeRun;
  now: number | null;
  /** The prompt or delivery as written in the graph, variables unfilled. */
  template: string;
  /** The output node's type; null for every other kind. */
  outputType: WorkflowOutputType | null;
}) {
  const meta = NODE_STATUS_META[node.status];
  const workspace = useWorkspaceSlug();
  const triggerMeta = isWorkflowTriggerKind(node.kind) ? TRIGGER_META[node.kind] : null;
  const trigger = triggerMeta !== null;
  const outputMeta = outputType ? OUTPUT_META[outputType] : null;
  const isOutput = outputMeta !== null;
  const Icon = triggerMeta ? triggerMeta.icon : outputMeta ? outputMeta.icon : BotIcon;
  const started = node.startedAt ? Date.parse(node.startedAt) : null;
  const finished = node.finishedAt ? Date.parse(node.finishedAt) : null;
  const duration =
    started === null
      ? null
      : finished !== null
        ? formatDuration(finished - started)
        : now !== null
          ? `${formatDuration(now - started)} so far`
          : null;
  const input = node.input ?? (template || null);
  const output = node.output?.trim() ? node.output : null;

  return (
    <div className="space-y-5 p-4">
      <div className="flex items-start gap-3">
        <span
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset",
            trigger
              ? "bg-amber-500/15 text-amber-600 ring-amber-500/25 dark:text-amber-400"
              : isOutput
                ? "bg-sky-500/15 text-sky-600 ring-sky-500/25 dark:text-sky-400"
                : "bg-violet-500/15 text-violet-600 ring-violet-500/25 dark:text-violet-400"
          )}
        >
          <Icon className="size-4.5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-sm">{node.name}</p>
          <p className="truncate text-muted-foreground text-xs">
            {triggerMeta ? triggerMeta.label : outputMeta ? outputMeta.label : (node.agentName ?? "Agent")}
            {node.startedAt && ` · started ${clockTime(node.startedAt)}`}
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-0.5">
          <span className={cn("flex items-center gap-1 text-xs [&>svg]:size-3.5", meta.className)}>
            {meta.icon}
            {meta.label}
          </span>
          {duration && (
            <span className="text-muted-foreground text-xs tabular-nums">{duration}</span>
          )}
        </div>
      </div>

      {node.error && (
        <p className="whitespace-pre-wrap rounded-md bg-destructive/10 px-2.5 py-2 text-destructive text-xs">
          {node.error}
        </p>
      )}

      {trigger ? (
        <>
          <p className="text-muted-foreground text-xs">
            The run started here; the nodes wired after it started right away.
          </p>
          {output && (
            <section className="space-y-1.5">
              <h3 className="font-medium text-muted-foreground text-xs">Trigger payload</h3>
              <Foldable label="payload" text={output}>
                <pre className="whitespace-pre-wrap break-words rounded-md bg-muted/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed">
                  {output}
                </pre>
              </Foldable>
            </section>
          )}
        </>
      ) : isOutput ? (
        <>
          <p className="text-muted-foreground text-xs">
            {outputType === "notification"
              ? "Wrote an unread inbox item for every member of the workspace."
              : "Called the URL from the workflow's backend, with its API key if one is set."}
          </p>
          {input && (
            <section className="space-y-1.5">
              <h3 className="font-medium text-muted-foreground text-xs">
                {outputType === "notification" ? "Delivered" : "Request body"}
              </h3>
              <Foldable
                label={outputType === "notification" ? "delivery" : "request"}
                text={input}
              >
                <pre className="whitespace-pre-wrap break-words rounded-md bg-muted/60 px-2.5 py-2 font-sans text-xs leading-relaxed">
                  {input}
                </pre>
              </Foldable>
            </section>
          )}
          <section className="space-y-1.5">
            <h3 className="font-medium text-muted-foreground text-xs">Result</h3>
            {output ? (
              <Foldable label="result" text={output}>
                <pre className="whitespace-pre-wrap break-words rounded-md bg-muted/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed">
                  {output}
                </pre>
              </Foldable>
            ) : (
              <p className="rounded-md border border-dashed px-3 py-2.5 text-muted-foreground text-xs">
                {node.status === "running"
                  ? "The delivery is running…"
                  : node.status === "pending"
                    ? "Waits for the nodes before it."
                    : "No result."}
              </p>
            )}
          </section>
        </>
      ) : (
        <>
          {input && (
            <section className="space-y-1.5">
              <h3 className="font-medium text-muted-foreground text-xs">
                {node.input ? "Prompt sent" : "Prompt"}
                {!node.input && (
                  <span className="font-normal"> · variables are filled in when it starts</span>
                )}
              </h3>
              <Foldable label="prompt" text={input}>
                <pre className="whitespace-pre-wrap break-words rounded-md bg-muted/60 px-2.5 py-2 font-sans text-xs leading-relaxed">
                  {input}
                </pre>
              </Foldable>
            </section>
          )}

          <section className="space-y-1.5">
            <h3 className="font-medium text-muted-foreground text-xs">Output</h3>
            {output ? (
              <Foldable label="output" text={output}>
                <div className="rounded-md border bg-card px-3 py-2.5 text-sm">
                  <MessageResponse>{output}</MessageResponse>
                </div>
              </Foldable>
            ) : (
              <p className="rounded-md border border-dashed px-3 py-2.5 text-muted-foreground text-xs">
                {node.status === "running"
                  ? "The agent is working on it…"
                  : node.status === "pending"
                    ? "Waits for the nodes before it."
                    : node.status === "completed"
                      ? "The agent replied with nothing."
                      : "No output."}
              </p>
            )}
          </section>

          {node.sessionId && (
            <Link
              className="inline-flex items-center gap-1 text-muted-foreground text-xs underline-offset-4 hover:text-foreground hover:underline"
              href={workspaceHref(workspace, `/sessions/${node.sessionId}`)}
            >
              Open the conversation
              <ExternalLinkIcon className="size-3" />
            </Link>
          )}
        </>
      )}
    </div>
  );
}
