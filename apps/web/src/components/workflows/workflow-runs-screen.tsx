import { PlayIcon, RefreshCwIcon } from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import { workflowsApi } from "@/lib/workflows/client";
import type { WorkflowDetail, WorkflowRunSummary } from "@apex/protocol/workflows";

import { PageHeader } from "../page-header";
import {
  formatDuration,
  fullDate,
  messageOf,
  RunStatusBadge,
  RunTriggerBadge,
  timeAgo,
  useNow,
} from "./shared";

/** How often the page refreshes while a run is going. */
const POLL_MS = 3_000;
/** The API returns the latest runs only. */
const LATEST_RUNS = 50;

type LoadState = "loading" | "ready" | "not-found" | "error";

export function WorkflowRunsScreen({ workflowId }: { workflowId: string }) {
  const workspace = useWorkspaceSlug();
  const router = useRouter();
  const [workflow, setWorkflow] = useState<WorkflowDetail | null>(null);
  const [runs, setRuns] = useState<WorkflowRunSummary[] | null>(null);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  /** A refresh failed; the runs still on screen are the last good copy. */
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const loadedRef = useRef(false);
  const running = runs?.some((run) => run.status === "running") ?? false;
  const now = useNow();

  // (Re)load the workflow and its runs; also the way back from a failed load.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      workflowsApi.get(workspace, workflowId),
      workflowsApi.listRuns(workspace, workflowId),
    ]).then(
      ([detail, list]) => {
        if (cancelled) return;
        setWorkflow(detail);
        setRuns(list);
        setLoadState("ready");
        setError(null);
        loadedRef.current = true;
      },
      (err) => {
        if (cancelled) return;
        if (!loadedRef.current) {
          setLoadState(err instanceof ApiError && err.status === 404 ? "not-found" : "error");
        }
        setError(messageOf(err, "Couldn't refresh the runs"));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workflowId, reloadKey, workspace]);

  // Follow a run while it lasts. The effect stops as soon as none is running.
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
        const list = await workflowsApi.listRuns(workspace, workflowId);
        if (!cancelled) {
          setRuns(list);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(messageOf(err, "Couldn't refresh the runs"));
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
  }, [workflowId, running, reloadKey, workspace]);

  // Catch up right away when the tab comes back.
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) setReloadKey((key) => key + 1);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  const runAgain = async () => {
    if (starting) return;
    setStarting(true);
    setError(null);
    try {
      const started = await workflowsApi.startRun(workspace, workflowId);
      router.push(workspaceHref(workspace, `/workflows/${workflowId}/runs/${started.id}`));
    } catch (err) {
      setError(messageOf(err, "Couldn't start the workflow"));
      setStarting(false);
    }
  };

  const title = (
    <span className="flex min-w-0 items-center gap-1.5">
      <Link
        className="shrink-0 text-muted-foreground hover:text-foreground"
        href={workspaceHref(workspace, `/workflows/${workflowId}`)}
      >
        ← {workflow?.name ?? "Workflow"}
      </Link>
      <span className="text-muted-foreground">·</span>
      <span className="shrink-0">Runs</span>
      {runs && <span className="text-muted-foreground tabular-nums">{runs.length}</span>}
    </span>
  );

  if (loadState === "not-found" || loadState === "error") {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <PageHeader tabTitle={workflow ? `Runs of ${workflow.name}` : "Workflow runs"} title={title} />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="font-medium">
            {loadState === "not-found" ? "Workflow not found" : "Couldn't load the runs"}
          </p>
          <p className="text-muted-foreground text-sm">
            {loadState === "not-found"
              ? "It may have been deleted."
              : "Check that the API is reachable and try again."}
          </p>
          <Link
            className="text-sm underline-offset-4 hover:underline"
            href={workspaceHref(workspace, "/workflows")}
          >
            Back to Workflows
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader tabTitle={workflow ? `Runs of ${workflow.name}` : "Workflow runs"} title={title}>
        <Button
          disabled={starting}
          onClick={runAgain}
          size="sm"
          title="Start the workflow again from its trigger"
        >
          <PlayIcon />
          {starting ? "Starting…" : "Run again"}
        </Button>
        <Button onClick={() => setReloadKey((key) => key + 1)} size="sm" variant="outline">
          <RefreshCwIcon />
          Refresh
        </Button>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl space-y-6 px-4 py-6">
          <p className="max-w-2xl text-muted-foreground text-sm">
            Every run of this workflow, newest first. A run walks the chain node by node; open one
            to follow its nodes and logs.
          </p>

          {error && (
            <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <span className="text-destructive">Couldn&apos;t refresh the runs: {error}</span>
              <Button
                className="ml-auto"
                onClick={() => setReloadKey((key) => key + 1)}
                size="sm"
                variant="outline"
              >
                <RefreshCwIcon />
                Retry
              </Button>
            </div>
          )}

          {!runs && !error && <p className="text-muted-foreground text-sm">Loading runs…</p>}

          {runs &&
            (runs.length ? (
              <>
                <ul className="divide-y rounded-xl border bg-card">
                  {runs.map((run) => (
                    <RunRow key={run.id} now={now} run={run} workflowId={workflowId} />
                  ))}
                </ul>
                {runs.length >= LATEST_RUNS && (
                  <p className="text-muted-foreground text-xs">
                    Showing the latest {LATEST_RUNS} runs.
                  </p>
                )}
              </>
            ) : (
              <div className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">
                No runs yet. Run again starts the workflow from its trigger.
              </div>
            ))}
        </div>
      </div>
    </main>
  );
}

function RunRow({
  run,
  workflowId,
  now,
}: {
  run: WorkflowRunSummary;
  workflowId: string;
  /** The clock, null until mounted; running durations wait for it. */
  now: number | null;
}) {
  const workspace = useWorkspaceSlug();
  const started = Date.parse(run.startedAt);
  const end = run.finishedAt ? Date.parse(run.finishedAt) : null;
  const duration =
    end !== null
      ? formatDuration(end - started)
      : now !== null
        ? `${formatDuration(now - started)} so far`
        : null;
  return (
    <li className="relative flex items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/40">
      <RunStatusBadge className="mt-0.5" status={run.status} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <Link
            className="font-medium text-sm outline-none after:absolute after:inset-0"
            href={workspaceHref(workspace, `/workflows/${workflowId}/runs/${run.id}`)}
          >
            <time dateTime={run.startedAt} title={`Started ${fullDate(run.startedAt)}`}>
              {timeAgo(run.startedAt)}
            </time>
          </Link>
          <span className="text-muted-foreground text-xs">
            <RunTriggerBadge trigger={run.trigger} />
          </span>
          {duration && (
            <span className="ml-auto shrink-0 text-muted-foreground text-xs tabular-nums">
              {duration}
            </span>
          )}
        </div>
        {run.error && <p className="mt-1 line-clamp-2 text-destructive text-xs">{run.error}</p>}
      </div>
    </li>
  );
}
