// Contract between the backend and workers: the long-lived processes that
// claim queued runs and start a sandbox for each. Workers only connect out.
//
//   POST /api/worker/claim                            ClaimRequest → ClaimResponse (long-poll)
//   POST /api/worker/heartbeat                        Heartbeat → HeartbeatResponse
//   POST /api/worker/sandboxes/:runId/exited          SandboxExit → 204
//   POST /api/worker/sandboxes/:runId/issues          SandboxIssueReport → 204
//
// Every request carries `Authorization: Bearer <worker token>`. The token names
// the worker: the server generates one for its built-in worker each time it
// starts, and a server admin creates one for each external worker.

/**
 * How far a provider's sandboxes are separated from the machine they run on
 * and from each other, weakest first.
 *
 * - `none`: a process on the worker's machine, running as the worker's OS
 *   user. It can see that machine's files, processes and network.
 * - `container`: its own filesystem, process and network namespaces, sharing
 *   a kernel with other tenants.
 * - `vm`: its own kernel: a microVM or a VM per sandbox.
 *
 * A provider declares the weakest level it can guarantee.
 */
export type SandboxIsolation = "none" | "container" | "vm";

/** Every isolation level, weakest first. */
export const SANDBOX_ISOLATIONS: readonly SandboxIsolation[] = ["none", "container", "vm"];

export function isSandboxIsolation(value: unknown): value is SandboxIsolation {
  return (SANDBOX_ISOLATIONS as readonly unknown[]).includes(value);
}

/** Sent with every request. */
export type WorkerIdentity = {
  /** Random per process: a second process with the same token takes over. */
  instanceId: string;
};

export type ClaimRequest = WorkerIdentity & {
  /** Free slots, 1–32. The backend returns at most this many runs. */
  slots: number;
  /** `SandboxProvider.name`, e.g. "local". */
  provider: string;
  /** `SandboxProvider.isolation`, recorded on the runs this claim takes. */
  isolation: SandboxIsolation;
};

export type ClaimResponse = {
  /** Empty when nothing was queued before the long-poll timed out. */
  runs: ClaimedRun[];
};

export type ClaimedRun = {
  runId: string;
  /** Which claim of the run this is. Echoed in heartbeats and exits. */
  attempt: number;
  /** The run token for the runner. Sent only here, once per attempt. */
  token: string;
  /** Hard wall-clock limit for the sandbox. The provider enforces it. */
  timeoutMs: number;
};

export type Heartbeat = WorkerIdentity & {
  provider: string;
  /** The provider's `isolation`. */
  isolation: SandboxIsolation;
  slots: number;
  /** Every run the worker holds, including sandboxes still being created. */
  sandboxes: SandboxReport[];
};

export type SandboxReport = {
  runId: string;
  attempt: number;
  /** The provider's id. Absent while `creating`. */
  sandboxId?: string;
  state: "creating" | "running";
};

export type HeartbeatResponse = {
  /** Destroy these now: their run has ended, or the attempt is no longer current. */
  destroy: { runId: string; attempt: number }[];
};

/**
 * The `reason` of a sandbox its worker ended because the worker itself was
 * told to stop. The backend words it for people; it isn't a crash.
 */
export const WORKER_SHUT_DOWN = "The worker shut down.";

export type SandboxExit = WorkerIdentity & {
  attempt: number;
  /**
   * - `create`: the provider couldn't create the sandbox. The run is requeued
   *   if it has attempts left.
   * - `run`: the sandbox started and has stopped. The run is closed unless it
   *   has already ended.
   */
  stage: "create" | "run";
  /** User-facing reason, e.g. the runner's last stderr line. Max 300 chars. */
  reason?: string;
  /**
   * What the provider knows beyond the reason, kept as a run issue.
   */
  exitCode?: number | null;
  signal?: string | null;
  /** The last of the sandbox's console or output, at most `MAX_RUN_ISSUE_OUTPUT_CHARS`. */
  output?: string;
  /** How long the sandbox ran, in ms. */
  ranMs?: number;
};

/**
 * Body of `POST /api/worker/sandboxes/:runId/issues`: something the worker
 * noticed about one of its sandboxes that `exited` doesn't carry, e.g. the
 * console of a sandbox the backend gave up on, captured before the worker
 * destroyed it. Kept as a run issue; never changes the run.
 */
export type SandboxIssueReport = WorkerIdentity & {
  attempt: number;
  kind: string;
  message: string;
  details?: Record<string, unknown>;
};
