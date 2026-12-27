// What a worker runs: one sandbox per claimed run. A provider package creates
// the sandbox (a local process today; a container or a VM later) and starts
// the runner inside it.
import type { SandboxIsolation } from "@apex/protocol/dispatch";

export type { SandboxIsolation };

export interface SandboxProvider {
  /** e.g. "local". Reported in claims and heartbeats. */
  readonly name: string;
  /**
   * How far its sandboxes are isolated. Reported in claims and heartbeats;
   * `none` makes the runner run the agent guarded.
   */
  readonly isolation: SandboxIsolation;
  /**
   * Create a sandbox that runs the runner, and start it. Resolves once it has
   * started; rejects if it couldn't be created. `signal` aborts the creation.
   * The worker destroys every sandbox it holds when it stops.
   */
  create(spec: SandboxSpec, signal: AbortSignal): Promise<Sandbox>;
}

export type SandboxSpec = {
  runId: string;
  attempt: number;
  /** The worker id. */
  owner: string;
  /**
   * For the runner and the provider's own runner configuration. Never the
   * worker's environment: only `APEX_BACKEND_URL` and `APEX_RUN_ID` today.
   */
  env: Record<string, string>;
  /**
   * The run token. Never put it in `env`: the provider passes it on stdin
   * (with APEX_RUN_TOKEN_STDIN=1).
   */
  runToken: string;
  /** Kill the sandbox after this long, whatever it is doing. */
  timeoutMs: number;
};

export interface Sandbox {
  /** The provider's id, e.g. a PID or a container id. */
  readonly id: string;
  readonly runId: string;
  readonly attempt: number;
  /** Settles once the sandbox has stopped. Never rejects, settles exactly once. */
  readonly exited: Promise<SandboxExitInfo>;
  /** Stop the sandbox if it is running, and delete it. Idempotent, also after it exited. */
  destroy(): Promise<void>;
  /**
   * The last of what the sandbox printed so far (its console, or the
   * runner's stdout and stderr), newest last, at most a few KB. The worker
   * reads it before it destroys a sandbox the backend gave up on, so the run
   * issue says what the sandbox was doing. Optional: a provider that keeps no
   * output leaves it out.
   */
  output?(): string;
}

export type SandboxExitInfo = {
  /** The runner exited with status 0. */
  ok: boolean;
  /** A short reason when not ok, e.g. the runner's last stderr line. */
  reason?: string;
  /** The runner's exit code, when the provider knows it. */
  exitCode?: number | null;
  /** The signal that ended it, e.g. "SIGKILL", when the provider knows it. */
  signal?: string | null;
  /** The last of what the sandbox printed, as `Sandbox.output()` gives it. */
  output?: string;
};

/** How much output a provider keeps for `Sandbox.output()` and `SandboxExitInfo.output`. */
export const SANDBOX_OUTPUT_TAIL_CHARS = 8_192;
