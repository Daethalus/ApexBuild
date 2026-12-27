// The worker's loop: claim queued runs, start a sandbox for each, report them
// in heartbeats, and clean up what the backend no longer wants.
import { setTimeout as sleep } from "node:timers/promises";

import { type ClaimedRun, type HeartbeatResponse, type SandboxExit, WORKER_SHUT_DOWN } from "@apex/protocol/dispatch";
import { MAX_RUN_ISSUE_OUTPUT_CHARS } from "@apex/protocol/run-issues";
import type { Sandbox, SandboxExitInfo, SandboxProvider } from "@apex/provider";

import {
  errorMessage,
  WorkerAuthError,
  WorkerForbiddenError,
  WorkerProtocolError,
  WorkerTakenOverError,
  type WorkerBackend,
} from "./backend.ts";

export const HEARTBEAT_MS = 5_000;
const CLAIM_ERROR_MIN_MS = 1_000;
/** Short: a server that is back after a restart has runs waiting. */
const CLAIM_ERROR_MAX_MS = 5_000;
/** The first heartbeat is repeated this often at first, then less, until the backend answers. */
const CONNECT_MIN_MS = 100;
const CONNECT_MAX_MS = 2_000;
/** How long `stop` keeps trying to report the runs it ended. */
const STOP_REPORT_MS = 5_000;

type Tracked = {
  runId: string;
  attempt: number;
  state: "creating" | "running";
  sandbox?: Sandbox;
  /** Aborts `provider.create` when the sandbox must go before it exists. */
  creating: AbortController;
  /** Set when the sandbox is destroyed on purpose; its exit must not be reported. */
  destroyRequested: boolean;
  /** The full start, so `stop` can wait for an in-flight creation. */
  creation?: Promise<void>;
  /** The report of its exit, made once; `stop` waits for one under way. */
  report?: Promise<void>;
  /** When the sandbox started running, for `ranMs`. */
  runningSince?: number;
};

/** The exit's diagnostics for the backend. */
function exitDiagnostics(info: SandboxExitInfo, runningSince: number | undefined) {
  return {
    ...(info.exitCode !== undefined && { exitCode: info.exitCode }),
    ...(info.signal !== undefined && { signal: info.signal }),
    ...(info.output && { output: info.output.slice(-MAX_RUN_ISSUE_OUTPUT_CHARS) }),
    ...(runningSince !== undefined && { ranMs: Date.now() - runningSince }),
  };
}

export type WorkerOptions = {
  /** Names the folder of its runs' directories. The server knows the worker by its token. */
  owner: string;
  instanceId: string;
  slots: number;
  /** Where runners reach the backend. */
  backendUrl: string;
  backend: WorkerBackend;
  provider: SandboxProvider;
  log(...args: unknown[]): void;
  /**
   * The backend refused this worker for good: a wrong token,
   * another process that took over, or a protocol it no longer serves. The worker
   * has stopped working by then and ends its runs.
   */
  onFatal?: (err: Error) => void;
  heartbeatMs?: number;
};

/**
 * One worker. `start` returns at once: the worker sends heartbeats until the
 * backend answers one, and only then claims runs, so the backend may start
 * listening later. That first heartbeat also makes the backend requeue what an
 * earlier instance lost in a crash. `stop` ends every run this worker holds
 * and reports it.
 */
export class SandboxWorker {
  readonly #options: WorkerOptions;
  readonly #tracked = new Map<string, Tracked>();
  /** Destroys still in progress; their sandboxes count against the slots. */
  readonly #destroying = new Set<Promise<void>>();
  /** Resolved on anything the claim loop may be waiting for. */
  readonly #waiters = new Set<() => void>();
  /** Aborts the claim, the heartbeats and the waits when the worker stops. */
  readonly #stopping = new AbortController();
  /** Aborts the claim only: a draining worker goes on with its runs. */
  readonly #draining = new AbortController();
  /** Aborts the exit reports: `stop` leaves nothing running behind it. */
  readonly #reporting = new AbortController();

  #loop: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #heartbeat: Promise<HeartbeatResponse | null> | null = null;
  /** The last heartbeat failed: a repeated failure isn't logged again. */
  #heartbeatFailing = false;

  constructor(options: WorkerOptions) {
    this.#options = options;
  }

  get tracked() {
    return [...this.#tracked.values()];
  }

  start(): void {
    this.#loop ??= this.#run();
  }

  /**
   * Take no new runs, wait up to `ms` for the current ones to end, then
   * `stop`. Heartbeats go on meanwhile. Never rejects.
   */
  async drain(ms: number): Promise<void> {
    this.#draining.abort();
    this.#wake();
    // A claim in flight may still have brought runs.
    await this.#loop;
    if (this.#tracked.size) this.#options.log(`Waiting up to ${ms / 1000} s for ${this.#tracked.size} run(s) to end.`);
    const deadline = AbortSignal.any([this.#stopping.signal, AbortSignal.timeout(ms)]);
    deadline.addEventListener("abort", () => this.#wake(), { once: true });
    while (this.#tracked.size + this.#destroying.size > 0 && !deadline.aborted) await this.#change();
    await this.stop();
  }

  /** End every run and resolve once they are gone. Idempotent; never rejects. */
  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop();
    return this.#stopPromise;
  }

  async #run() {
    let delay = CONNECT_MIN_MS;
    while (!(await this.heartbeat())) {
      if (this.#stopping.signal.aborted || this.#draining.signal.aborted) return;
      await this.#pause(delay);
      delay = Math.min(delay * 2, CONNECT_MAX_MS);
    }
    if (this.#stopping.signal.aborted) return;
    this.#options.log("Connected.");
    this.#heartbeatTimer = setInterval(
      () => void this.heartbeat(),
      this.#options.heartbeatMs ?? HEARTBEAT_MS
    );
    await this.#claimLoop();
  }

  async #stop() {
    this.#halt();
    await this.#loop;
    await this.#heartbeat;

    const timer = setTimeout(() => this.#reporting.abort(), STOP_REPORT_MS);
    await Promise.all([
      ...this.#destroying,
      ...this.tracked.map((tracked) => this.#endOnStop(tracked)),
    ]);
    clearTimeout(timer);
    this.#reporting.abort();
  }

  /** Stop claiming and heartbeating; runs in progress are left to `stop`. */
  #halt() {
    this.#stopping.abort();
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#wake();
  }

  /** Destroy one run's sandbox because the worker stops, and report it. */
  async #endOnStop(tracked: Tracked) {
    // A sandbox that was still being created never ran, so its run goes back
    // in the queue. One that ran is closed.
    const stage = tracked.state === "creating" ? "create" : "run";
    const { sandbox, runningSince } = tracked;
    const output = readOutput(sandbox);
    tracked.destroyRequested = true;
    tracked.creating.abort();
    await sandbox?.destroy().catch(() => {});
    // A creation in flight destroys what it started before it settles.
    await tracked.creation;
    await this.#reportExited(tracked, stage, WORKER_SHUT_DOWN, {
      ...(output && { output }),
      ...(runningSince !== undefined && { ranMs: Date.now() - runningSince }),
    });
    this.#untrack(tracked);
  }

  async #claimLoop() {
    const { instanceId, slots, provider, backend, log } = this.#options;
    const signal = AbortSignal.any([this.#stopping.signal, this.#draining.signal]);
    let delay = CLAIM_ERROR_MIN_MS;
    while (!signal.aborted) {
      const free = slots - this.#tracked.size - this.#destroying.size;
      if (free <= 0) {
        await this.#change();
        continue;
      }
      try {
        const runs = await backend.claim(
          {
            instanceId,
            slots: free,
            provider: provider.name,
            isolation: provider.isolation,
          },
          signal
        );
        delay = CLAIM_ERROR_MIN_MS;
        // Also when the worker was told to stop meanwhile: `stop` then finds
        // the runs tracked and gives them back.
        for (const run of runs) this.#start(run);
      } catch (err) {
        if (signal.aborted || this.#fatal(err)) return;
        log(`Claiming runs failed (${errorMessage(err)}); retrying in ${delay} ms`);
        await this.#pause(delay);
        delay = Math.min(delay * 2, CLAIM_ERROR_MAX_MS);
      }
    }
  }

  /** Track synchronously, before any `await`, so the next heartbeat lists it. */
  #start(run: ClaimedRun) {
    // The same run claimed again, for a new attempt: the backend gave up on
    // the old sandbox, so destroy it rather than lose track of it.
    const previous = this.#tracked.get(run.runId);
    if (previous) this.#retire(previous, "The run was claimed again for a new attempt.");
    const tracked: Tracked = {
      runId: run.runId,
      attempt: run.attempt,
      state: "creating",
      creating: new AbortController(),
      destroyRequested: false,
    };
    this.#tracked.set(tracked.runId, tracked);
    tracked.creation = this.#create(tracked, run);
  }

  /** Never rejects: a failure is reported. */
  async #create(tracked: Tracked, run: ClaimedRun) {
    const { provider, owner, backendUrl } = this.#options;
    try {
      const sandbox = await provider.create(
        {
          runId: run.runId,
          attempt: run.attempt,
          owner,
          env: { APEX_BACKEND_URL: backendUrl, APEX_RUN_ID: run.runId },
          runToken: run.token,
          timeoutMs: run.timeoutMs,
        },
        tracked.creating.signal
      );
      if (tracked.destroyRequested) {
        await sandbox.destroy().catch(() => {});
        return;
      }
      tracked.sandbox = sandbox;
      tracked.state = "running";
      tracked.runningSince = Date.now();
      this.#watchExit(tracked, sandbox);
    } catch (err) {
      // A creation aborted because the run ended or the worker is stopping is
      // not the provider's failure to report.
      if (tracked.destroyRequested) return;
      this.#options.log(`Creating the sandbox for ${tracked.runId} failed: ${errorMessage(err)}`);
      await this.#reportExited(tracked, "create", errorMessage(err));
      this.#untrack(tracked);
    }
  }

  #watchExit(tracked: Tracked, sandbox: Sandbox) {
    void sandbox.exited.then(async (info) => {
      if (tracked.destroyRequested) return;
      if (!info.ok) {
        this.#options.log(
          `Sandbox for ${tracked.runId} (attempt ${tracked.attempt}) exited: ` +
            `${info.reason ?? "no reason"}` +
            (info.exitCode !== undefined ? ` (code ${info.exitCode})` : "") +
            (info.signal ? ` (${info.signal})` : "")
        );
      }
      await this.#reportExited(tracked, "run", info.reason, exitDiagnostics(info, tracked.runningSince));
      await sandbox.destroy().catch(() => {});
      this.#untrack(tracked);
    });
  }

  /** Tell the backend how a sandbox ended. Only the first call per sandbox reports. */
  #reportExited(
    tracked: Tracked,
    stage: "create" | "run",
    reason?: string,
    diagnostics: Partial<SandboxExit> = {}
  ): Promise<void> {
    tracked.report ??= this.#sendExit(tracked, stage, reason, diagnostics);
    return tracked.report;
  }

  async #sendExit(
    tracked: Tracked,
    stage: "create" | "run",
    reason: string | undefined,
    diagnostics: Partial<SandboxExit>
  ) {
    const { backend, instanceId, log } = this.#options;
    try {
      await backend.sandboxExited(
        tracked.runId,
        {
          instanceId,
          attempt: tracked.attempt,
          stage,
          ...(reason ? { reason } : {}),
          ...diagnostics,
        },
        this.#reporting.signal
      );
    } catch (err) {
      if (this.#fatal(err)) return;
      log(`Reporting ${tracked.runId} as exited (${stage}) failed:`, errorMessage(err));
    }
  }

  /** One heartbeat, or the one in flight. `null` when it failed. */
  heartbeat(): Promise<HeartbeatResponse | null> {
    this.#heartbeat ??= this.#sendHeartbeat().finally(() => {
      this.#heartbeat = null;
    });
    return this.#heartbeat;
  }

  async #sendHeartbeat(): Promise<HeartbeatResponse | null> {
    const { instanceId, provider, backend, log } = this.#options;
    // A draining worker has no free slot: what it still runs is all it takes.
    const slots = this.#draining.signal.aborted ? Math.max(1, this.#tracked.size) : this.#options.slots;
    const { signal } = this.#stopping;
    if (signal.aborted) return null;
    try {
      const res = await backend.heartbeat(
        {
          instanceId,
          provider: provider.name,
          isolation: provider.isolation,
          slots,
          sandboxes: this.tracked.map((tracked) => ({
            runId: tracked.runId,
            attempt: tracked.attempt,
            ...(tracked.sandbox && { sandboxId: tracked.sandbox.id }),
            state: tracked.state,
          })),
        },
        signal
      );
      if (this.#heartbeatFailing) log("The server answers again.");
      this.#heartbeatFailing = false;
      if (signal.aborted) return res;
      for (const { runId, attempt } of res.destroy) {
        const tracked = this.#tracked.get(runId);
        if (tracked?.attempt === attempt) {
          this.#retire(tracked, "The backend no longer wants the run's sandbox.");
        }
      }
      return res;
    } catch (err) {
      if (signal.aborted || this.#fatal(err)) return null;
      if (!this.#heartbeatFailing) log(`Heartbeat failed, trying again: ${errorMessage(err)}`);
      this.#heartbeatFailing = true;
      return null;
    }
  }

  /**
   * Stop tracking a sandbox the backend no longer wants and destroy it in the
   * background, so a slow kill never holds up a heartbeat. Its exit is not
   * reported: the backend already knows. Until the destroy finishes, the
   * sandbox still counts against the slots. A sandbox still being created is
   * destroyed by `#create` once the provider returns it.
   */
  #retire(tracked: Tracked, why: string) {
    tracked.destroyRequested = true;
    tracked.creating.abort();
    const { sandbox } = tracked;
    // A running sandbox the backend gave up on (its lease ran out, it was
    // requeued): what it printed last is often the only clue why. The
    // backend drops the report for a run that ended normally.
    if (sandbox) this.#reportDestroyed(tracked, sandbox, why);
    const done: Promise<void> = (sandbox ? sandbox.destroy().catch(() => {}) : tracked.creation ?? Promise.resolve())
      .finally(() => {
        this.#destroying.delete(done);
        this.#wake();
      });
    this.#destroying.add(done);
    this.#untrack(tracked);
  }

  /** Send a destroyed sandbox's last output as a run issue, in the background. */
  #reportDestroyed(tracked: Tracked, sandbox: Sandbox, why: string) {
    const { backend, provider, instanceId, log } = this.#options;
    const output = readOutput(sandbox);
    const ranMs =
      tracked.runningSince !== undefined ? Date.now() - tracked.runningSince : undefined;
    log(
      `Destroying the sandbox for ${tracked.runId} (attempt ${tracked.attempt}): ${why}` +
        (ranMs !== undefined ? ` It ran ${Math.round(ranMs / 1000)} s.` : "")
    );
    void backend
      .sandboxIssue?.(
        tracked.runId,
        {
          instanceId,
          attempt: tracked.attempt,
          kind: "sandbox_destroyed",
          message: `The worker destroyed the running sandbox: ${why}`,
          details: {
            why,
            sandboxId: sandbox.id,
            provider: provider.name,
            ...(ranMs !== undefined && { ranMs }),
            ...(output && { output }),
          },
        },
        this.#stopping.signal
      )
      .catch((err) => {
        if (this.#stopping.signal.aborted || this.#fatal(err)) return;
        log(`Reporting the destroyed sandbox of ${tracked.runId} failed:`, errorMessage(err));
      });
  }

  #untrack(tracked: Tracked) {
    if (this.#tracked.get(tracked.runId) !== tracked) return;
    this.#tracked.delete(tracked.runId);
    this.#wake();
  }

  /** Wait, but not past a stop or a drain. */
  #pause(ms: number): Promise<void> {
    const signal = AbortSignal.any([this.#stopping.signal, this.#draining.signal]);
    return sleep(ms, undefined, { signal }).catch(() => {});
  }

  /** Resolves when a run ended, or the worker was told to stop or drain. */
  #change(): Promise<void> {
    return new Promise((resolve) => this.#waiters.add(resolve));
  }

  #wake() {
    for (const wake of this.#waiters) wake();
    this.#waiters.clear();
  }

  /**
   * True when the backend refuses this worker for good: a wrong token, a
   * refused worker, a takeover, or a protocol version it no longer
   * serves. The worker then stops and ends its runs; `onFatal` hears why.
   */
  #fatal(err: unknown): boolean {
    if (
      !(err instanceof WorkerAuthError) &&
      !(err instanceof WorkerForbiddenError) &&
      !(err instanceof WorkerTakenOverError) &&
      !(err instanceof WorkerProtocolError)
    ) {
      return false;
    }
    if (this.#stopping.signal.aborted) return true;
    // The process that replaces this one may connect while it drains, as in a
    // rolling update. The runs here talk to the server themselves: let them end.
    if (err instanceof WorkerTakenOverError && this.#draining.signal.aborted) {
      if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
      return true;
    }
    this.#halt();
    this.#options.log(`The worker stops: ${err.message}`);
    this.#options.onFatal?.(err);
    // Not awaited: this runs inside the loop `stop` waits for.
    void this.stop();
    return true;
  }
}

/** A sandbox's last output, if its provider keeps any. Never throws. */
function readOutput(sandbox: Sandbox | undefined): string | undefined {
  try {
    return sandbox?.output?.()?.slice(-MAX_RUN_ISSUE_OUTPUT_CHARS) || undefined;
  } catch {
    return undefined;
  }
}
