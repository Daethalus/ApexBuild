// What the watchdog makes of each run issue kind. Kinds are open-ended: one that isn't here is a warning
// that stands alone.

/** Kinds that mean the run itself was lost, not just a hiccup on the way. */
export const CRITICAL_ISSUE_KINDS = new Set([
  "sandbox_exited",
  "sandbox_not_started",
  "lease_expired",
  "runner_stopped",
  "oom_kill",
  "fatal",
  "run_failed",
]);

/**
 * Kinds that are over by the time they are recorded: the runner reports a
 * backend outage once the backend answers again. They stay in the run's
 * issues, but nobody has to act on them. A run that doesn't survive the
 * outage leaves one of the kinds below too.
 */
export const RECOVERED_ISSUE_KINDS = ["backend_unreachable"] as const;

/** The runner or its sandbox went away under a run that was going. */
export const RUNNER_LOST_KINDS = new Set([
  "lease_expired",
  "sandbox_exited",
  "fatal",
  "runner_stopped",
  "runner_signaled",
  "backend_lost",
  "run_closed",
  "sandbox_destroyed",
]);

const SANDBOX_START_KINDS = new Set(["sandbox_not_started", "sandbox_create_failed", "requeued"]);

/** A cause that belongs to the worker, so the runs it hits are one problem. */
export type WorkerCause = "runner_lost" | "sandbox_start" | "out_of_memory";

/** The worker's cause behind a kind; null when the run itself is the problem. */
export function workerCause(kind: string | null): WorkerCause | null {
  if (kind === null) return null;
  if (kind === "oom_kill") return "out_of_memory";
  if (SANDBOX_START_KINDS.has(kind)) return "sandbox_start";
  if (RUNNER_LOST_KINDS.has(kind)) return "runner_lost";
  return null;
}

/** Which of a run's kinds says most about what happened, best first. */
const TELLING = [
  "oom_kill",
  "sandbox_not_started",
  "lease_expired",
  "sandbox_exited",
  "fatal",
  "runner_stopped",
  "run_failed",
  "sandbox_create_failed",
  "runner_signaled",
  "backend_lost",
  "runner_reported_failure",
  "run_closed",
  "runtime_failed",
  "requeued",
  "sandbox_destroyed",
];

/** Orders kinds by how much they say; unknown ones come last. */
export function byTelling(a: string, b: string): number {
  const rank = (kind: string) => {
    const at = TELLING.indexOf(kind);
    return at < 0 ? TELLING.length : at;
  };
  return rank(a) - rank(b) || a.localeCompare(b);
}

/** A run cut off because the server itself stopped. It has an issue, but is never escalated. */
export const SERVER_STOPPED_ISSUE = "server_stopped";
