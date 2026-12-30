// A worker follows its server's build (docs/architecture.md §5.10). The server
// names the build in its heartbeats' answers. The worker downloads it while its
// runs go on, takes no new ones until those are over, however long that takes,
// and lets itself be replaced.
import { setTimeout as sleep } from "node:timers/promises";

import type { WorkerUpdateReport, WorkerVersion } from "@apex/protocol/updates";
import type { ContainerEngine } from "@apex/provider/engine";

import { errorMessage } from "./backend.ts";

const IDLE_POLL_MS = 1_000;
/** The helper gives the new container 3 minutes, then starts this one again: a new process. */
const REPLACE_MS = 10 * 60_000;
const MAX_MESSAGE = 300;

/** How the container this process runs in gets another build. `providers.ts` has the real one, tests use a fake. */
export type SelfUpdate = {
  /** The build this process is. */
  build: string;
  /** Why it can't be replaced, as the end of a sentence; null when it can. */
  problem(engine: ContainerEngine): Promise<string | null>;
  download(engine: ContainerEngine, build: string, signal: AbortSignal): Promise<void>;
  /** Start what replaces the container. It stops this process soon. */
  replace(engine: ContainerEngine, build: string): Promise<void>;
};

export type UpdaterOptions = {
  self: SelfUpdate;
  /** Nothing would be cut off now: no run, and no image being built. */
  idle(): boolean;
  /** `version`, `report` or `holding` changed. */
  changed(): void;
  /** Send a heartbeat with what is true now. False when the server didn't answer it. */
  tell(): Promise<boolean>;
  log(...args: unknown[]): void;
  pollMs?: number;
  replaceMs?: number;
};

export class Updater {
  readonly #options: UpdaterOptions;
  /** Undefined until there is a provider, null when that has none. */
  #engine: ContainerEngine | null | undefined;
  #version: WorkerVersion;
  #report: WorkerUpdateReport | undefined;
  #work: { build: string; abort: AbortController } | null = null;
  /** The helper is on its way and can't be called back. */
  #replacing = false;

  constructor(options: UpdaterOptions) {
    this.#options = options;
    this.#version = { build: options.self.build, updatable: false };
  }

  get version(): WorkerVersion {
    return this.#version;
  }

  /** How far it is. Undefined while there is nothing to do. */
  get report(): WorkerUpdateReport | undefined {
    return this.#report;
  }

  /** The worker takes no new runs. */
  get holding(): boolean {
    return this.#report?.state === "waiting" || this.#report?.state === "replacing";
  }

  /** The engine that runs agents, which is the one this container is of too. Null: agents run without one. */
  use(engine: ContainerEngine | null): void {
    if (engine === this.#engine) return;
    this.#engine = engine;
    void (engine ? this.#options.self.problem(engine) : Promise.resolve("it runs agents without Docker or Podman."))
      .catch(errorMessage)
      .then((problem) => {
        if (this.#engine !== engine) return;
        const { build } = this.#options.self;
        this.#version = problem === null ? { build, updatable: true } : { build, updatable: false, reason: `It can't update itself: ${problem}`.slice(0, MAX_MESSAGE) };
        this.#options.changed();
      });
  }

  /** What the server's last answer says; null for nothing. */
  follow(build: string | null): void {
    if (this.#replacing) return;
    const wanted = build === this.#options.self.build ? null : build;
    if (wanted === (this.#work?.build ?? null)) return;
    this.#work?.abort.abort();
    this.#work = null;
    this.#set(undefined);
    if (!wanted) return;
    const abort = new AbortController();
    this.#work = { build: wanted, abort };
    void this.#update(wanted, abort.signal);
  }

  stop(): void {
    this.#work?.abort.abort();
  }

  #set(report: WorkerUpdateReport | undefined) {
    if (this.#report?.build === report?.build && this.#report?.state === report?.state && this.#report?.message === report?.message) return;
    this.#report = report;
    this.#options.changed();
  }

  async #update(build: string, signal: AbortSignal): Promise<void> {
    const { self, idle, tell, log, pollMs = IDLE_POLL_MS, replaceMs = REPLACE_MS } = this.#options;
    try {
      const engine = this.#engine;
      if (!engine) throw new Error("It has no container engine.");
      log(`Updating to ${build}: downloading it.`);
      this.#set({ build, state: "downloading" });
      await self.download(engine, build, signal);
      signal.throwIfAborted();
      this.#set({ build, state: "waiting" });
      if (!idle()) log("Updating: taking no new runs until the current ones are over.");
      while (!idle()) await sleep(pollMs, undefined, { signal });
      signal.throwIfAborted();
      this.#set({ build, state: "replacing" });
      // The server has to know: should this process be the worker again afterwards,
      // that is how it sees that the update failed. It also has to be there for the
      // new worker, which gives up without it.
      while (!(await tell())) await sleep(pollMs, undefined, { signal });
      signal.throwIfAborted();
      log("Updating: a container of the new build takes over.");
      this.#replacing = true;
      await self.replace(engine, build);
      await sleep(replaceMs, undefined, { signal });
      throw new Error("Its container wasn't replaced. The log of the container whose name ends with -updater says more.");
    } catch (err) {
      this.#replacing = false;
      if (signal.aborted) return;
      const message = errorMessage(err);
      log(`The update to ${build} failed, going on as before: ${message}`);
      this.#set({ build, state: "failed", message: message.slice(0, MAX_MESSAGE) });
    }
  }
}
