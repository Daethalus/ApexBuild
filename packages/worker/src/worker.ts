// The worker's loop: claim queued runs, start a sandbox for each, report them
// in heartbeats, and clean up what the backend no longer wants. What the
// sandboxes run in is `runtimes.ts`'s part, the workspaces' images are
// `images.ts`'s and the sessions' files `session-files.ts`'s.
import { setTimeout as sleep } from "node:timers/promises";

import { type ClaimedRun, type HeartbeatResponse, type SandboxExit, WORKER_SHUT_DOWN } from "@apex/protocol/dispatch";
import { MAX_RUN_ISSUE_OUTPUT_CHARS } from "@apex/protocol/run-issues";
import { WORKER_CONNECTED } from "@apex/protocol/updates";
import type { WorkerStatus } from "@apex/protocol/worker-settings";
import type { Sandbox, SandboxExitInfo } from "@apex/provider";
import type { GpuLoad } from "@apex/provider/gpu-load";

import {
  errorMessage,
  WorkerAuthError,
  WorkerForbiddenError,
  WorkerProtocolError,
  WorkerTakenOverError,
  type WorkerBackend,
} from "./backend.ts";
import { Images } from "./images.ts";
import { engineId, LeftBehind } from "./left-behind.ts";
import { MachineLoad } from "./load.ts";
import { Repositories } from "./repositories.ts";
import { type ProviderSource, type Runtime, Runtimes, type RuntimesOptions } from "./runtimes.ts";
import { SessionFiles, type SessionFilesOptions } from "./session-files.ts";
import { configFrom } from "./settings.ts";
import { type SelfUpdate, Updater, type UpdaterOptions } from "./updater.ts";

export const HEARTBEAT_MS = 5_000;
const CLAIM_ERROR_MIN_MS = 1_000;
/** Short: a server that is back after a restart has runs waiting. */
const CLAIM_ERROR_MAX_MS = 5_000;
/** The first heartbeat is repeated this often at first, then less, until the backend answers. */
const CONNECT_MIN_MS = 100;
const CONNECT_MAX_MS = 2_000;
/** How long `stop` keeps trying to report the runs it ended. */
const STOP_REPORT_MS = 5_000;
/** How long `stop` waits for providers to close. The next start cleans up what is left. */
const STOP_CLOSE_MS = 8_000;
const IMAGES_POLL_MS = 50;
/** Several changes at once make one early heartbeat. */
const NEWS_MS = 100;

type Tracked = {
  runId: string;
  attempt: number;
  /** The provider that was current when the run was claimed. It stays open until `free`. */
  runtime: Runtime;
  sessionId?: string;
  imageId?: string;
  /** Its sandbox is gone. */
  freed: Promise<void>;
  /** Give the provider back, once the sandbox is gone. Harmless when repeated. */
  free: () => void;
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

export type WorkerOptions = ProviderSource & {
  instanceId: string;
  /** Where runners reach the backend. */
  backendUrl: string;
  backend: WorkerBackend;
  /** Where the clones for building images go. */
  imageFolder: string;
  log(...args: unknown[]): void;
  /**
   * The backend refused this worker for good: a wrong token,
   * another process that took over, or a protocol it no longer serves. The worker
   * has stopped working by then and ends its runs.
   */
  onFatal?: (err: Error) => void;
  /** Lets the server update this worker. Absent for one that wasn't published, and for the server's own. */
  selfUpdate?: SelfUpdate;
  /** How busy this machine's GPUs are. Absent, or where it finds no way to tell: the provider is asked. */
  gpuLoad?: GpuLoad;
  heartbeatMs?: number;
  /** Shorter times, for tests. */
  times?: Pick<RuntimesOptions, "detectMs" | "retryMinMs" | "retryMaxMs"> &
    Pick<SessionFilesOptions, "reportMs" | "soonMs"> &
    Pick<UpdaterOptions, "pollMs" | "replaceMs"> & { imageCheckMs?: number; imageRetryMs?: number; leftMs?: number };
};

/**
 * One worker. `start` returns at once: the worker sends heartbeats until the
 * backend answers one with its settings, makes the provider they ask for, and
 * only then claims runs, so the backend may start listening later. That first heartbeat also makes the backend requeue what an
 * earlier instance lost in a crash. `stop` ends every run this worker holds
 * and reports it.
 */
export class SandboxWorker {
  readonly #options: WorkerOptions;
  readonly #tracked = new Map<string, Tracked>();
  /** Every run whose sandbox may still exist, also one that isn't tracked any more. */
  readonly #held = new Set<Tracked>();
  readonly #runtimes: Runtimes;
  /** What is on engines that aren't used any more. */
  readonly #left: LeftBehind;
  readonly #load = new MachineLoad();
  readonly #updater: Updater | null;
  /** What goes with the current provider. */
  #stores: { runtime: Runtime; images: Images | null; files: SessionFiles; repositories: Repositories | null } | null = null;
  /** The images of the last provider end their work before those of the next begin. */
  #imagesBefore: Promise<void> = Promise.resolve();
  #wantedImages: HeartbeatResponse["images"];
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
  #connected = false;
  #newsTimer: ReturnType<typeof setTimeout> | null = null;
  /** The provider the backend knows is ready: it may refuse claims before. */
  #announced: Runtime | null = null;
  /** The claim that waits for runs, and what it asked for. */
  #claim: { runtime: Runtime; slots: number; abort: AbortController } | null = null;
  /** The last heartbeat failed: a repeated failure isn't logged again. */
  #heartbeatFailing = false;

  constructor(options: WorkerOptions) {
    this.#options = options;
    const { detect, create, leftOn, log, times } = options;
    this.#left = new LeftBehind({
      open: leftOn ?? (async () => null),
      config: () => this.#runtimes.config,
      inUse: () => this.#runtimes.engines,
      changed: () => this.#stores?.files.soon(),
      log,
      ...(times?.leftMs && { firstMs: times.leftMs }),
    });
    this.#runtimes = new Runtimes({
      ...times,
      detect,
      create: async (config, detected, signal) => {
        if (detected?.engine) await this.#left.leave(detected.engine);
        return create(config, detected, signal);
      },
      log,
      changed: () => this.#news(),
    });
    this.#updater = options.selfUpdate
      ? new Updater({
          self: options.selfUpdate,
          idle: () => !this.#held.size && !this.#destroying.size && !this.#claim && !this.#stores?.images?.busy,
          changed: () => this.#news(),
          tell: async () => {
            // The one in flight was written before.
            await this.#heartbeat;
            return (await this.heartbeat()) !== null;
          },
          log,
          ...(times?.pollMs && { pollMs: times.pollMs }),
          ...(times?.replaceMs && { replaceMs: times.replaceMs }),
        })
      : null;
  }

  get tracked() {
    return [...this.#tracked.values()];
  }

  start(): void {
    if (this.#loop) return;
    this.#runtimes.start();
    this.#loop = this.#run();
  }

  /** The provider, the settings or what is known about them changed. */
  #news() {
    const { current, config } = this.#runtimes;
    if (this.#stores?.runtime !== current) this.#useStores(current);
    if (current) this.#updater?.use(current.engine);
    const claim = this.#claim;
    if (
      claim &&
      (claim.runtime !== this.#runtimes.forRuns ||
        !config?.settings.enabled ||
        claim.slots !== config.settings.slots ||
        this.#updater?.holding)
    ) {
      claim.abort.abort();
    }
    this.#wake();
    this.#tellSoon();
  }

  /** Look after the images and session files of this provider instead of the last one's. */
  #useStores(runtime: Runtime | null) {
    this.#stores?.files.stop();
    this.#stores?.repositories?.stop();
    const before = this.#stores?.images?.stop();
    if (before) this.#imagesBefore = before;
    this.#stores = null;
    if (!runtime) return;
    this.#left.soon();
    // Its last runs may go on beside the next one's.
    void runtime.closed.then(() => this.#left.soon());
    const { backend, instanceId, log, times, imageFolder } = this.#options;
    const { images, sessionData, repositories: copies } = runtime.provider;
    const changed = () => this.#tellSoon();
    const repositories = copies
      ? new Repositories({
          runtime,
          store: copies,
          git: (runId, id, signal) => backend.repositoryGit(runId, id, { instanceId }, signal),
          changed: () => this.#stores?.files.soon(),
          log,
        })
      : null;
    this.#stores = {
      runtime,
      repositories,
      images: images
        ? new Images(
            {
              runtime,
              store: images,
              folder: imageFolder,
              git: (id, signal) => backend.imageGit(id, { instanceId }, signal),
              sendLog: (id, seq, text, signal) => backend.imageLog(id, { instanceId, seq, text }, signal),
              inUse: () => [...this.#held].flatMap(({ imageId }) => imageId ?? []),
              changed,
              log,
              ...(times?.imageCheckMs && { checkMs: times.imageCheckMs }),
              ...(times?.imageRetryMs && { retryMinMs: times.imageRetryMs }),
            },
            this.#imagesBefore
          )
        : null,
      files: new SessionFiles({
        ...times,
        runtime,
        ...(sessionData && { store: sessionData }),
        ...(repositories && { repositories }),
        left: this.#left,
        inUse: (sessionId) => [...this.#held].some((held) => held.sessionId === sessionId),
        changed,
        log,
      }),
    };
    if (this.#wantedImages) this.#stores.images?.want(this.#wantedImages);
  }

  /** A heartbeat before its time: people wait for what it says. */
  #tellSoon() {
    if (!this.#connected || this.#newsTimer || this.#stopping.signal.aborted) return;
    this.#newsTimer = setTimeout(async () => {
      // The one in flight was written before the news.
      await this.#heartbeat;
      this.#newsTimer = null;
      await this.heartbeat();
    }, NEWS_MS);
  }

  /**
   * Take no new runs, wait up to `ms` for the current ones to end, then
   * `stop`. Heartbeats go on meanwhile. Never rejects.
   */
  async drain(ms: number): Promise<void> {
    this.#draining.abort();
    this.#updater?.stop();
    // Each provider closes after its last run; one being made isn't used any more.
    void this.#runtimes.stop();
    this.#news();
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
    for (;;) {
      const answer = await this.heartbeat();
      if (this.#stopping.signal.aborted || this.#draining.signal.aborted) return;
      if (answer) break;
      await this.#pause(delay);
      delay = Math.min(delay * 2, CONNECT_MAX_MS);
    }
    this.#connected = true;
    this.#options.log(WORKER_CONNECTED);
    this.#heartbeatTimer = setInterval(
      () => void this.heartbeat(),
      this.#options.heartbeatMs ?? HEARTBEAT_MS
    );
    await this.#claimLoop();
  }

  async #stop() {
    this.#halt();
    const closed = this.#runtimes.stop();
    this.#useStores(null);
    const left = this.#left.stop();
    const gpu = this.#options.gpuLoad?.close();
    await this.#loop;
    await this.#heartbeat;

    const timer = setTimeout(() => this.#reporting.abort(), STOP_REPORT_MS);
    await Promise.all([
      ...this.#destroying,
      ...this.tracked.map((tracked) => this.#endOnStop(tracked)),
    ]);
    clearTimeout(timer);
    this.#reporting.abort();
    let late: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<"late">((resolve) => {
      late = setTimeout(() => resolve("late"), STOP_CLOSE_MS);
    });
    if ((await Promise.race([Promise.all([closed, left, this.#imagesBefore, gpu]), waited])) === "late") {
      this.#options.log("Not everything could be cleaned up in time; the next start does the rest.");
    }
    clearTimeout(late);
  }

  /** Stop claiming and heartbeating; runs in progress are left to `stop`. */
  #halt() {
    this.#stopping.abort();
    this.#updater?.stop();
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    if (this.#newsTimer) clearTimeout(this.#newsTimer);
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
    tracked.free();
    await this.#reportExited(tracked, stage, WORKER_SHUT_DOWN, {
      ...(output && { output }),
      ...(runningSince !== undefined && { ranMs: Date.now() - runningSince }),
    });
    this.#untrack(tracked);
  }

  async #claimLoop() {
    const { instanceId, backend, log } = this.#options;
    const signal = AbortSignal.any([this.#stopping.signal, this.#draining.signal]);
    let delay = CLAIM_ERROR_MIN_MS;
    while (!signal.aborted) {
      const { config, forRuns: runtime } = this.#runtimes;
      const slots = config?.settings.enabled && !this.#updater?.holding ? config.settings.slots : 0;
      const free = slots - this.#tracked.size - this.#destroying.size;
      if (free <= 0 || !runtime) {
        await this.#change();
        continue;
      }
      if (this.#stores?.images?.settled === false) {
        await this.#pause(IMAGES_POLL_MS);
        continue;
      }
      if (this.#announced !== runtime) {
        if (!(await this.heartbeat())) await this.#pause(CLAIM_ERROR_MIN_MS);
        continue;
      }
      const { provider } = runtime;
      const abort = new AbortController();
      this.#claim = { runtime, slots, abort };
      // The runs it brings belong to this provider, also when it is replaced meanwhile.
      const release = runtime.use();
      try {
        const runs = await backend.claim(
          {
            instanceId,
            slots: free,
            provider: provider.name,
            isolation: provider.isolation,
            ...(runtime.engine && { engine: engineId(runtime.engine) }),
          },
          AbortSignal.any([signal, abort.signal])
        );
        delay = CLAIM_ERROR_MIN_MS;
        // Also when the worker was told to stop meanwhile: `stop` then finds
        // the runs tracked and gives them back.
        for (const run of runs) this.#start(run, runtime);
      } catch (err) {
        if (signal.aborted || this.#fatal(err)) return;
        // The settings changed: ask again by the new ones.
        if (abort.signal.aborted) continue;
        log(`Claiming runs failed (${errorMessage(err)}); retrying in ${delay} ms`);
        await this.#pause(delay);
        delay = Math.min(delay * 2, CLAIM_ERROR_MAX_MS);
      } finally {
        this.#claim = null;
        release();
      }
    }
  }

  /** Track synchronously, before any `await`, so the next heartbeat lists it. */
  #start(run: ClaimedRun, runtime: Runtime) {
    // The same run claimed again, for a new attempt: the backend gave up on
    // the old sandbox, so destroy it rather than lose track of it.
    const previous = this.#tracked.get(run.runId);
    if (previous) this.#retire(previous, "The run was claimed again for a new attempt.");
    const { promise: freed, resolve } = Promise.withResolvers<void>();
    const release = runtime.use();
    const tracked: Tracked = {
      runId: run.runId,
      attempt: run.attempt,
      runtime,
      ...(run.session && { sessionId: run.session.id }),
      ...(run.imageId && { imageId: run.imageId }),
      freed,
      free: () => {
        if (!this.#held.delete(tracked)) return;
        release();
        resolve();
        if (run.session) this.#stores?.files.used(run.session.id);
        this.#stores?.files.soon();
      },
      state: "creating",
      creating: new AbortController(),
      destroyRequested: false,
    };
    this.#tracked.set(tracked.runId, tracked);
    this.#held.add(tracked);
    if (run.session) this.#stores?.files.used(run.session.id);
    // Claimed for the provider before: the copies there are that one's.
    if (run.repositories && this.#stores?.runtime === runtime) this.#stores.repositories?.claimed(run.runId, run.repositories);
    tracked.creation = this.#create(tracked, run);
  }

  /** Never rejects: a failure is reported. */
  async #create(tracked: Tracked, run: ClaimedRun) {
    const { sessionId, runtime } = tracked;
    try {
      // Two sandboxes never work on one session's files: the last one may
      // still be stopping when its session's next run is here.
      const before = [...this.#held].filter((held) => held !== tracked && sessionId && held.sessionId === sessionId);
      if (before.length) {
        await Promise.race([
          Promise.all(before.map((held) => held.freed)),
          new Promise((resolve) => tracked.creating.signal.addEventListener("abort", resolve, { once: true })),
        ]);
      }
      if (tracked.destroyRequested) return;
      const sandbox = await runtime.provider.create(
        {
          runId: run.runId,
          attempt: run.attempt,
          owner: this.#runtimes.config!.workerId,
          env: { APEX_BACKEND_URL: this.#options.backendUrl, APEX_RUN_ID: run.runId },
          runToken: run.token,
          timeoutMs: run.timeoutMs,
          ...(run.session && { session: run.session }),
          ...(run.imageId && { imageId: run.imageId }),
          ...(run.repositories && { repositories: run.repositories.map(({ id }) => id) }),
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
      await this.#checkAfterFailure(runtime);
      if (tracked.destroyRequested) return;
      tracked.free();
      await this.#reportExited(tracked, "create", errorMessage(err));
      this.#untrack(tracked);
    }
  }

  /**
   * The engine may have stopped: then the server hears that before it gets the
   * run back, or this worker would claim it again and fail it.
   */
  async #checkAfterFailure(runtime: Runtime) {
    const { signal } = this.#stopping;
    if (signal.aborted) return;
    const stopped = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    await Promise.race([this.#runtimes.check(runtime), stopped]);
    if (this.#runtimes.forRuns === runtime) return;
    // The one in flight was written before.
    await this.#heartbeat;
    await this.heartbeat();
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
      tracked.free();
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

  /** How far it is with its settings, unless an update keeps it from taking runs anyway. */
  #status(): WorkerStatus | undefined {
    const { status } = this.#runtimes;
    if (!status || !this.#updater?.holding) return status;
    const left = this.#held.size;
    const message = left
      ? `It is updating ApexBuild and takes no new runs until the last ${left === 1 ? "one is" : `${left} are`} over.`
      : "It is updating ApexBuild, which takes a minute.";
    return { ...status, state: "preparing", message };
  }

  /** What this machine says itself. A worker in a container can't ask it, but its provider may. */
  #gpuPercents(): number[] | undefined {
    const { gpuLoad } = this.#options;
    return gpuLoad && !gpuLoad.missing ? gpuLoad.read() : this.#runtimes.current?.provider.gpuPercents?.();
  }

  /** One heartbeat, or the one in flight. `null` when it failed. */
  heartbeat(): Promise<HeartbeatResponse | null> {
    this.#heartbeat ??= this.#sendHeartbeat().finally(() => {
      this.#heartbeat = null;
    });
    return this.#heartbeat;
  }

  async #sendHeartbeat(): Promise<HeartbeatResponse | null> {
    const { instanceId, backend, log } = this.#options;
    const { signal } = this.#stopping;
    if (signal.aborted) return null;
    // Only from memory: a slow provider must not hold up a heartbeat.
    const { config, capabilities, current } = this.#runtimes;
    const status = this.#status();
    const update = this.#updater?.report;
    // A draining worker has no free slot: what it still runs is all it takes.
    const slots = this.#draining.signal.aborted ? Math.max(1, this.#tracked.size) : (config?.settings.slots ?? 1);
    // Before there is a provider, or between two: that of the runs, or the
    // weakest claim. Claims say what counts.
    const provider = current?.provider ?? this.tracked[0]?.runtime.provider ?? { name: "none", isolation: "none" };
    const gpuPercents = this.#gpuPercents();
    const files = this.#stores?.files ?? null;
    const repositories = this.#stores?.repositories;
    const sessionData = files?.report;
    const images = this.#stores?.images?.report();
    const settled = this.#stores?.images?.settled !== false;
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
          ...(capabilities && { capabilities }),
          ...(status && { status }),
          load: { ...this.#load.read(), ...(gpuPercents && { gpuPercents }) },
          ...(images && { images }),
          ...(sessionData && { sessionData }),
          ...(this.#updater && { version: this.#updater.version }),
          ...(update && { update }),
        },
        signal
      );
      if (this.#heartbeatFailing) log("The server answers again.");
      this.#heartbeatFailing = false;
      if (settled) this.#announced = current;
      if (sessionData) files?.delivered(sessionData);
      if (signal.aborted) return res;
      for (const { runId, attempt } of res.destroy) {
        const tracked = this.#tracked.get(runId);
        if (tracked?.attempt === attempt) {
          this.#retire(tracked, "The backend no longer wants the run's sandbox.");
        }
      }
      this.#updater?.follow(res.update?.build ?? null);
      const news = configFrom(res, this.#runtimes.config);
      if (news) this.#runtimes.apply(news);
      if (res.images) {
        this.#wantedImages = res.images;
        this.#stores?.images?.want(res.images);
      }
      if (sessionData && res.sessionData) files?.apply(sessionData, res.sessionData);
      if (files && sessionData && res.deleteCopies?.length) void repositories?.remove(res.deleteCopies, files.listedAt(sessionData));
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
        tracked.free();
        this.#destroying.delete(done);
        this.#wake();
      });
    this.#destroying.add(done);
    this.#untrack(tracked);
  }

  /** Send a destroyed sandbox's last output as a run issue, in the background. */
  #reportDestroyed(tracked: Tracked, sandbox: Sandbox, why: string) {
    const { backend, instanceId, log } = this.#options;
    const { provider } = tracked.runtime;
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
