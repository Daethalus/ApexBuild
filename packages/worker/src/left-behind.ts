// What this worker keeps on an engine it doesn't run agents with now: somebody
// chose Podman instead of Docker, or the runtime `local`. No provider looks
// after that any more. So the worker does it by itself, as long as the engine
// answers: sessions' files follow the server's rules like all others and are in
// the same report, and what can be made again is deleted. Design:
// docs/runtimes.md §5.
import type { SessionDataAction, SessionDataItem } from "@apex/protocol/dispatch";
import type { SessionDataStore } from "@apex/provider";
import type { ContainerEngine } from "@apex/provider/engine";

import { errorMessage } from "./backend.ts";
import type { ProviderSource } from "./runtimes.ts";
import type { WorkerConfig } from "./settings.ts";

/** Not at once: somebody may be trying things out, and going back needs what is deleted here. */
const FIRST_MS = 60_000;
const EVERY_MS = 60 * 60_000;

/** The session files on an engine that isn't in use. */
export type LeftStore = SessionDataStore & {
  engine: ContainerEngine;
  close(): Promise<void>;
};

/**
 * `SessionDataItem.engine`. Docker's client may drive Podman, and an engine with
 * and without root has other volumes.
 */
export const engineId = ({ name, server, rootless, desktop }: ContainerEngine): string =>
  `${server ?? name}${desktop ? "-desktop" : ""}${rootless ? "-rootless" : ""}`;

export type LeftBehindOptions = {
  open: NonNullable<ProviderSource["leftOn"]>;
  config(): WorkerConfig | null;
  /** `Runtimes.engines`. */
  inUse(): ReadonlySet<string> | null;
  /** Something was found: make a list. */
  changed(): void;
  log(...args: unknown[]): void;
  firstMs?: number;
};

export class LeftBehind {
  readonly #options: LeftBehindOptions;
  readonly #stores = new Map<string, LeftStore>();
  /** Every engine this machine has was looked at. */
  #looked = false;
  #looking: Promise<void> | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;

  constructor(options: LeftBehindOptions) {
    this.#options = options;
  }

  /** The provider changed: look soon. */
  soon(): void {
    this.#schedule(this.#options.firstMs ?? FIRST_MS);
  }

  /** Undefined until somebody looked. */
  async list(): Promise<SessionDataItem[] | undefined> {
    if (!this.#looked && !this.#stores.size) return undefined;
    const lists = await Promise.all(
      [...this.#stores].map(async ([engine, store]) => (await store.list()).map((item) => ({ ...item, engine })))
    );
    return lists.flat();
  }

  /** Whether the action is about files here. */
  has({ engine }: SessionDataAction): boolean {
    return engine !== undefined && this.#stores.has(engine);
  }

  async apply(action: SessionDataAction): Promise<void> {
    await this.#stores.get(action.engine!)?.apply([action]);
  }

  /** A provider is about to be made for this engine: it looks after everything there. */
  async leave(engine: ContainerEngine): Promise<void> {
    // It hears at its next step that the engine isn't free.
    await this.#looking;
    const store = this.#stores.get(engineId(engine));
    this.#stores.delete(engineId(engine));
    await store?.close();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    const stores = [...this.#stores.values()];
    this.#stores.clear();
    await Promise.all([this.#looking, ...stores.map((store) => store.close())]);
  }

  #schedule(ms: number) {
    if (this.#stopped) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      const config = this.#options.config();
      if (this.#looking || !config || !this.#options.inUse()) return this.soon();
      this.#looking = this.#look(config).finally(() => {
        this.#looking = null;
      });
    }, ms);
    this.#timer.unref();
  }

  async #look(settings: WorkerConfig) {
    const { open, inUse, changed, log } = this.#options;
    /** Nobody uses it, and nobody is about to. */
    const free = (engine: ContainerEngine) => !this.#stopped && inUse()?.has(engine.server ?? engine.name) === false;
    let all = true;
    for (const name of ["docker", "podman"] as const) {
      try {
        const store = await open(name, settings, (engine) => free(engine) && !this.#stores.has(engineId(engine)));
        if (!store) continue;
        // Chosen meanwhile.
        if (!free(store.engine)) await store.close();
        else this.#stores.set(engineId(store.engine), store);
      } catch (err) {
        all = false;
        log(`Looking for what is left in ${name === "docker" ? "Docker" : "Podman"} failed: ${errorMessage(err)}`);
      }
    }
    this.#looked ||= all;
    this.#schedule(EVERY_MS);
    if (!this.#stopped) changed();
  }
}
