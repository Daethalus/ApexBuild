// Run issues: a durable record of everything that went
// wrong around a run (a failure, a requeue, a lease that ran out, a sandbox
// that exited or was destroyed, a runner that lost the backend), with enough
// context to tell later *why*. The backend writes them; workers and runners
// report what only they can see. No dependencies: imported by the app, the
// runner and the worker.

/** Who noticed the issue. */
export type RunIssueSource = "backend" | "worker" | "runner";

/**
 * What happened. Open-ended on purpose: the backend accepts any short
 * snake_case kind a worker or runner reports, so a newer one can add kinds.
 *
 * Backend: `run_failed` (every failed run, whatever failed it),
 * `lease_expired`, `requeued`; `queue_expired` only in older rows (a run no
 * worker claims now waits instead of failing).
 * Worker: `sandbox_exited`, `sandbox_create_failed`, `sandbox_destroyed`.
 * Runner: `backend_unreachable`, `backend_lost`, `run_closed`, `fatal`,
 * `runner_signaled`, `agent_failed`.
 */
export type RunIssueKind = string;

/** One recorded issue, as the API and the platform tools return it. */
export type RunIssue = {
  id: string;
  runId: string;
  sessionId: string | null;
  attempt: number | null;
  source: RunIssueSource;
  kind: RunIssueKind;
  /** One line, for people. */
  message: string;
  /** Everything else known at the time, e.g. the runner's last health. */
  details: Record<string, unknown>;
  createdAt: string;
};

/**
 * What a runner knows about its own machine, sent with its events at most
 * every `RUNNER_HEALTH_INTERVAL_MS`. The backend keeps the latest one on the
 * run, so a run that goes silent leaves its last known state behind. Every
 * field is optional: a sandbox may not expose cgroups or pressure stall info.
 */
export type RunnerHealth = {
  /** When the runner took it (its own clock). ISO 8601. */
  at: string;
  /** Seconds since the runner started. */
  uptimeS?: number;
  /** The runner process: resident set and V8 heap, in MiB. */
  rssMiB?: number;
  heapUsedMiB?: number;
  /** The machine (VM or container) as the OS sees it, in MiB. */
  memTotalMiB?: number;
  memAvailableMiB?: number;
  swapFreeMiB?: number;
  /** The cgroup the runner is in, when it has a limit: usage and limit in MiB. */
  cgroupMemMiB?: number;
  cgroupMemMaxMiB?: number;
  /** Times the kernel's OOM killer acted in that cgroup (`memory.events`). */
  oomKills?: number;
  /** 1-minute load average, and the CPUs it is out of. */
  load1?: number;
  cpus?: number;
  /** Memory pressure: % of the last 10 s some task stalled on memory (PSI). */
  memPressure10?: number;
  /** Longest event-loop stall since the last report, in ms. */
  eventLoopMaxMs?: number;
  /** Free space where the agent works, in MiB. */
  diskFreeMiB?: number;
};

/** How often a runner attaches its health to the events it sends. */
export const RUNNER_HEALTH_INTERVAL_MS = 10_000;

/**
 * Body of `POST /api/runner/runs/:id/issues` and, with the worker's identity
 * and attempt, of `POST /api/worker/sandboxes/:runId/issues`. Accepted after
 * the run has closed too: the reporter often only learns something went wrong
 * once it has.
 */
export type RunIssueReport = {
  kind: RunIssueKind;
  message: string;
  details?: Record<string, unknown>;
};

/** Longest `message` the backend keeps. */
export const MAX_RUN_ISSUE_MESSAGE_CHARS = 500;
/** Longest console or log tail a report may carry (`details.output`). */
export const MAX_RUN_ISSUE_OUTPUT_CHARS = 8_192;
/** Largest `details` the backend keeps, serialized. */
export const MAX_RUN_ISSUE_DETAILS_BYTES = 16_384;
/** Reports one run may send; later ones are dropped (and say so in the log). */
export const MAX_REPORTED_ISSUES_PER_RUN = 50;
