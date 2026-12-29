// The providers of a worker: makes the one its settings ask for, and closes
// the one before after its last run. Design: docs/runtimes.md §2.
//
// Nothing here is awaited by a heartbeat. A provider may take minutes to start
// (it downloads ApexBuild's image), fail, or hang; the worker goes on saying
// what it is at.
import { setTimeout as sleep } from "node:timers/promises";

import type { Availability, WorkerCapabilities, WorkerEngine, WorkerStatus } from "@apex/protocol/worker-settings";
import type { SandboxProvider } from "@apex/provider";
import type { ContainerEngine } from "@apex/provider/engine";

import { errorMessage } from "./backend.ts";
import type { LeftStore } from "./left-behind.ts";
import { providerKey, type WorkerConfig } from "./settings.ts";

const DETECT_MS = 5 * 60_000;
/** While there is no engine (somebody may be installing or starting one), or it is too slow. */
const DETECT_ENGINE_MS = 30_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** An answer this old is good enough for the first try to make a provider. */
const DETECTION_FRESH_MS = 30_000;
const MAX_MESSAGE = 300;

export type Detected = {
  capabilities: WorkerCapabilities;
  /** The engine the setting chooses, when it answers. */
  engine: ContainerEngine | null;
  /** ApexBuild's own image. */
  apexImage: string;
  /** What gave no answer in time: it may work, on a machine that is busy. */
  slow?: readonly Part[];
};

/** What a worker's settings may need of its machine. */
type Part = "docker" | "podman" | "sandbox" | "gpu";

/** Where providers come from. `providers.ts` has the real ones, tests use fakes. */
export type ProviderSource = {
  /** What the machine can do. May take long; never awaited by a heartbeat. */
  detect(engine: WorkerEngine): Promise<Detected>;
  /**
   * `detected` is null for the local runtime, which needs nothing of it.
   * `signal` aborts when nobody wants the provider any more. It then rejects
   * soon, with nothing left behind. One that is made anyway is used or closed.
   */
  create(config: WorkerConfig, detected: Detected | null, signal: AbortSignal): Promise<SandboxProvider>;
  /**
   * What this worker made with an engine it doesn't use any more. Null when the
   * engine isn't installed or has no session files of this worker, or when `free`
   * says no. Rejects when the engine doesn't answer: it may have some. Deletes what can be made again. `free` is asked before each step.
   */
  leftOn?(name: "docker" | "podman", config: WorkerConfig, free: (engine: ContainerEngine) => boolean): Promise<LeftStore | null>;
};

export type RuntimesOptions = ProviderSource & {
  log(...args: unknown[]): void;
  /** The current provider, the settings, the status or the capabilities changed. */
  changed(): void;
  detectMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
};

/** A provider with those who use it: it closes once it was retired and nobody does. */
export class Runtime {
  readonly key: string;
  readonly provider: SandboxProvider;
  /** The engine it was made with. */
  readonly engine: ContainerEngine | null;
  /** Settles once the provider was closed. Never rejects. */
  readonly closed: Promise<void>;
  readonly #close: () => void;
  #users = 0;
  #retired = false;
  #closing = false;

  constructor(
    key: string,
    provider: SandboxProvider,
    engine: ContainerEngine | null,
    log: (...args: unknown[]) => void
  ) {
    this.key = key;
    this.provider = provider;
    this.engine = engine;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.closed = promise;
    this.#close = () => {
      if (this.#closing) return;
      this.#closing = true;
      void (async () => {
        try {
          await provider.close?.();
        } catch (err) {
          log(`Closing the ${provider.name} provider failed: ${errorMessage(err)}`);
        }
        resolve();
      })();
    };
  }

  /** Keep it open. The result gives it back; calling that twice is harmless. */
  use(): () => void {
    this.#users++;
    let used = true;
    return () => {
      if (!used) return;
      used = false;
      this.#users--;
      if (this.#retired && !this.#users) this.#close();
    };
  }

  retire(): void {
    this.#retired = true;
    if (!this.#users) this.#close();
  }

  /** Take back `retire`, when the settings were changed back in time. */
  revive(): boolean {
    if (this.#closing) return false;
    this.#retired = false;
    return true;
  }
}

export class Runtimes {
  readonly #options: RuntimesOptions;
  readonly #stopping = new AbortController();
  #config: WorkerConfig | null = null;
  #key = "";
  /** Aborted when `#key` changes or the worker stops: whoever waits for the old one looks again. */
  #superseded = new AbortController();
  #current: Runtime | null = null;
  /** The machine didn't answer in time when it was last looked at. `#current` stays, with all it is doing. */
  #slow = false;
  readonly #retired = new Set<Runtime>();
  /** Providers being made, by key. Those with an engine are made one at a time. */
  readonly #making = new Map<string, { engine: boolean; done: Promise<void>; abort: AbortController }>();
  #preparing = false;
  #state: Omit<WorkerStatus, "revision"> = { state: "preparing" };
  #detected: { engine: WorkerEngine; at: number; result: Detected } | null = null;
  #detecting: { engine: WorkerEngine; done: Promise<Detected> } | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** Ends the pause before the next try. */
  #retry: (() => void) | null = null;

  constructor(options: RuntimesOptions) {
    this.#options = options;
  }

  get config(): WorkerConfig | null {
    return this.#config;
  }

  /** The provider, whose images and session files the worker looks after. Null while there is none that works. */
  get current(): Runtime | null {
    return this.#current;
  }

  /** The provider new runs get: the current one, unless its machine is too slow for them now. */
  get forRuns(): Runtime | null {
    return this.#slow ? null : this.#current;
  }

  get capabilities(): WorkerCapabilities | undefined {
    return this.#detected?.result.capabilities;
  }

  /**
   * What answers behind the engines that providers have ("docker" or "podman"),
   * also those that only end their runs. Null while the next provider's isn't settled.
   */
  get engines(): ReadonlySet<string> | null {
    if (!this.#current || this.#making.size) return null;
    return new Set([this.#current, ...this.#retired].flatMap(({ engine }) => (engine ? [engine.server ?? engine.name] : [])));
  }

  /** Undefined until the server sent settings. */
  get status(): WorkerStatus | undefined {
    return this.#config ? { revision: this.#config.revision, ...this.#state } : undefined;
  }

  /** Look at the machine, now and every few minutes. */
  start(): void {
    if (this.#timer || this.#stopping.signal.aborted) return;
    void this.#look();
    this.#lookLater();
  }

  #lookLater() {
    if (this.#timer) clearTimeout(this.#timer);
    const every = this.#options.detectMs ?? DETECT_MS;
    const soon = !this.#detected?.result.engine || this.#slow;
    this.#timer = setTimeout(() => {
      void this.#look();
      this.#lookLater();
    }, soon ? Math.min(every, DETECT_ENGINE_MS) : every);
  }

  /**
   * A container couldn't be made: look whether the machine still can. When it
   * can't, there is no provider `forRuns` afterwards, and the status says why.
   */
  async check(runtime: Runtime): Promise<void> {
    if (runtime.engine && this.#current === runtime) await this.#look();
  }

  /** What the machine can do from now on, not what a look under way may have seen before. */
  async #look(): Promise<void> {
    await this.#detecting?.done.catch(() => {});
    if (this.#stopping.signal.aborted) return;
    await this.#detect(this.#config?.settings.engine ?? "auto").catch(() => {});
  }

  /** Follow these settings from now on. */
  apply(config: WorkerConfig): void {
    if (this.#stopping.signal.aborted) return;
    this.#config = config;
    const { engine } = config.settings;
    const looked = this.#detecting?.engine ?? this.#detected?.engine;
    if (looked !== undefined && looked !== engine) void this.#detect(engine).catch(() => {});
    const key = providerKey(config);
    if (key !== this.#key) {
      this.#key = key;
      this.#retireCurrent();
      // Changed there and back while the old one still had runs.
      for (const runtime of this.#retired) {
        if (runtime.key === key && runtime.revive()) {
          this.#retired.delete(runtime);
          this.#adopt(runtime);
          break;
        }
      }
      this.#superseded.abort();
      this.#superseded = new AbortController();
      this.#abortMaking();
      if (!this.#current) this.#prepare();
    }
    this.#options.changed();
  }

  /**
   * Make no more providers, and close each once nobody uses it. Resolves when
   * all are closed, one still being made included.
   */
  async stop(): Promise<void> {
    if (!this.#stopping.signal.aborted) {
      this.#stopping.abort();
      this.#superseded.abort();
      this.#abortMaking();
      if (this.#timer) clearTimeout(this.#timer);
      this.#retireCurrent();
    }
    while (this.#making.size) await Promise.allSettled([...this.#making.values()].map(({ done }) => done));
    await Promise.all([...this.#retired].map((runtime) => runtime.closed));
  }

  /** A download of gigabytes for settings that no longer count. */
  #abortMaking() {
    for (const { abort } of this.#making.values()) abort.abort();
  }

  #retireCurrent() {
    const runtime = this.#current;
    this.#current = null;
    this.#slow = false;
    if (runtime) this.#dispose(runtime);
  }

  #dispose(runtime: Runtime) {
    this.#retired.add(runtime);
    void runtime.closed.then(() => this.#retired.delete(runtime));
    runtime.retire();
  }

  #adopt(runtime: Runtime) {
    this.#current = runtime;
    this.#set({ state: "ready" });
  }

  #set(state: Omit<WorkerStatus, "revision">) {
    const { message } = state;
    const next = { ...state, ...(message && { message: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE - 1)}…` : message }) };
    if (next.state === this.#state.state && next.message === this.#state.message) return;
    this.#state = next;
    this.#options.changed();
  }

  /** The loop that ends with a provider for the settings of that moment. Only one runs. */
  #prepare() {
    if (this.#preparing) return;
    this.#preparing = true;
    void this.#prepareLoop().finally(() => {
      this.#preparing = false;
      // Lost again before this was over.
      if (!this.#current && !this.#stopping.signal.aborted) this.#prepare();
    });
  }

  async #prepareLoop() {
    const { log } = this.#options;
    const min = this.#options.retryMinMs ?? RETRY_MIN_MS;
    let pause = min;
    let failure = "";
    let lookAgain = false;
    while (!this.#stopping.signal.aborted && !this.#current) {
      const config = this.#config!;
      const superseded = this.#superseded.signal;
      try {
        await this.#make(this.#key, config, lookAgain, superseded);
      } catch (err) {
        if (superseded.aborted) {
          pause = min;
          lookAgain = false;
          continue;
        }
        const message = errorMessage(err);
        if (failure !== message) log(`Can't run agents: ${message}`);
        failure = message;
        this.#set({ state: "problem", message });
        const woken = await this.#pause(pause, superseded);
        // What woke it is what a new look would find.
        lookAgain = !woken;
        pause = woken ? min : Math.min(pause * 2, this.#options.retryMaxMs ?? RETRY_MAX_MS);
      }
    }
  }

  /** Make the provider for `key`, or join one under way. It becomes the current one unless it was superseded. */
  async #make(key: string, config: WorkerConfig, lookAgain: boolean, superseded: AbortSignal): Promise<void> {
    const { settings } = config;
    const local = settings.runtime === "local";
    // A problem stays on the page until it is known to be over.
    if (this.#state.state !== "problem") this.#set({ state: "preparing", message: preparingMessage(config) });
    let detected: Detected | null = null;
    if (!local) {
      const known = this.#detected;
      const fresh = known?.engine === settings.engine && Date.now() - known.at < DETECTION_FRESH_MS;
      detected = fresh && !lookAgain ? known.result : await unlessAborted(this.#detect(settings.engine), superseded);
      const missing = whatIsMissing(config, detected);
      if (missing) throw new Error(missing.reason);
      // Changed quickly several times: the one in the making was told to stop,
      // and the next waits for that instead of starting beside it. Also one for
      // these settings, when they were changed there and back.
      for (;;) {
        const other = [...this.#making].find(([otherKey, making]) => making.engine && (otherKey !== key || making.abort.signal.aborted))?.[1];
        if (!other) break;
        await unlessAborted(other.done.catch(() => {}), superseded);
        // It was ready before it heard that it should stop, and is wanted again.
        if (this.#current) return;
      }
    }
    this.#set({ state: "preparing", message: preparingMessage(config) });
    let making = this.#making.get(key);
    if (!making || making.abort.signal.aborted) {
      const abort = new AbortController();
      making = { engine: !local, done: this.#create(key, config, detected, abort.signal), abort };
      this.#making.set(key, making);
      making.done.catch(() => {});
    }
    await unlessAborted(making.done, superseded);
  }

  async #create(key: string, config: WorkerConfig, detected: Detected | null, signal: AbortSignal): Promise<void> {
    try {
      const provider = await this.#options.create(config, detected, signal);
      const runtime = new Runtime(key, provider, detected?.engine ?? null, this.#options.log);
      if (this.#key === key && !this.#current && !this.#stopping.signal.aborted) {
        this.#adopt(runtime);
        // ApexBuild's image is here now, so a container can try what wasn't known.
        if (detected) void this.#look();
      } else this.#dispose(runtime);
    } finally {
      if (this.#making.get(key)?.abort.signal === signal) this.#making.delete(key);
    }
  }

  /** One look at the machine at a time; the same question twice gets one answer. */
  #detect(engine: WorkerEngine): Promise<Detected> {
    if (this.#detecting?.engine === engine) return this.#detecting.done;
    const before = this.#detecting?.done;
    const done = (async () => {
      await before?.catch(() => {});
      try {
        const result = await this.#options.detect(engine);
        this.#found(engine, result);
        return result;
      } catch (err) {
        this.#options.log(`Looking for Docker and Podman failed: ${errorMessage(err)}`);
        throw err;
      }
    })();
    this.#detecting = { engine, done };
    const forget = () => {
      if (this.#detecting?.done === done) this.#detecting = null;
    };
    done.then(forget, forget);
    return done;
  }

  #found(engine: WorkerEngine, result: Detected) {
    if (this.#stopping.signal.aborted) return;
    const { settings } = this.#config ?? {};
    const used = settings?.runtime === "container" && settings.engine === engine ? this.#current?.engine : null;
    // `auto` may find the other engine first now: no reason to leave this one.
    const missing = used ? whatIsMissing(this.#config!, { ...result, engine: used }, result.engine?.name) : null;
    if (missing && result.slow?.includes(missing.part)) {
      // No answer isn't a no: a disk that is busy with an image makes every container slow. Giving
      // the provider up would end that build, which starts again, and so on. What the machine
      // can do stays what was last seen.
      this.#slow = true;
      this.#lookLater();
      const name = (used!.server ?? used!.name) === "podman" ? "Podman" : "Docker";
      const message =
        `${name} is too slow for new runs now. The machine or its disk is very busy, or ${name} hangs and needs a restart. ` +
        "What is under way goes on.";
      if (this.#state.message !== message) this.#options.log(`Taking no new runs: ${message}`);
      this.#set({ state: "problem", message });
      return;
    }
    if (this.#slow && !missing) {
      this.#slow = false;
      this.#options.log("Taking runs again.");
      this.#set({ state: "ready" });
    }
    const before = JSON.stringify(this.capabilities);
    this.#detected = { engine, at: Date.now(), result };
    if (before === JSON.stringify(result.capabilities)) return;
    this.#retry?.();
    if (missing) {
      this.#options.log(`Taking no new runs: ${missing.reason}`);
      this.#retireCurrent();
      this.#set({ state: "problem", message: missing.reason });
      this.#prepare();
    }
    this.#options.changed();
  }

  /** True when it was cut short by a change of what the machine can do. */
  async #pause(ms: number, superseded: AbortSignal): Promise<boolean> {
    const woken = new AbortController();
    this.#retry = () => woken.abort();
    await sleep(ms, undefined, { signal: AbortSignal.any([superseded, woken.signal]) }).catch(() => {});
    this.#retry = null;
    return woken.signal.aborted;
  }
}

function preparingMessage({ settings }: WorkerConfig): string {
  if (settings.runtime === "local") return "Getting ready.";
  const what = settings.sandbox ? "sandboxes" : "containers";
  return `Getting ${what} ready. The first time this downloads ApexBuild's image, which can take some minutes.`;
}

/**
 * What these settings need and this machine hasn't got, with the reason for a
 * person; null when nothing is missing. `checked` is the engine the sandbox and GPU
 * were looked at with, when that may be another than `engine`.
 */
function whatIsMissing(
  { settings }: WorkerConfig,
  { capabilities, engine }: Detected,
  checked: string | undefined = engine?.name
): { part: Part; reason: string } | null {
  if (!engine || !capabilities[engine.name].available) {
    const { docker, podman } = capabilities;
    const absent = ({ reason }: Availability) => /isn't installed/.test(reason ?? "");
    const asked = settings.engine !== "auto" ? settings.engine : (engine?.name ?? (absent(docker) ? "podman" : "docker"));
    const part = engine?.name ?? asked;
    if (!engine && settings.engine === "auto" && absent(docker) && absent(podman)) {
      return { part, reason: "Neither Docker nor Podman is installed." };
    }
    return { part, reason: capabilities[asked].reason ?? "Neither Docker nor Podman answers on this machine." };
  }
  if (checked !== engine.name) return null;
  // What nobody could look at yet the provider tries itself, and says what is wrong.
  const lacks = ({ available, unknown }: Availability) => !available && !unknown;
  if (settings.sandbox && lacks(capabilities.sandbox)) {
    return { part: "sandbox", reason: capabilities.sandbox.reason ?? "Sandboxes don't work on this machine." };
  }
  if (settings.gpu && lacks(capabilities.gpu)) {
    return { part: "gpu", reason: capabilities.gpu.reason ?? "This machine has no GPU for containers." };
  }
  return null;
}

/** `work`, but reject as soon as the signal aborts. The work itself goes on. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error("Superseded."));
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
