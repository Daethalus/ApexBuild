// The files sessions keep on this worker between their runs: tells the server
// what there is, and does what it answers. Design: docs/runtimes.md §5.
//
// Listing and packing may take long, so both happen beside the heartbeats: one
// takes the list that is ready, if there is a new one.
import {
  MAX_SESSION_DATA_ITEMS,
  type SessionDataAction,
  type SessionDataReport,
} from "@apex/protocol/dispatch";
import type { SessionDataStore } from "@apex/provider";

import { errorMessage } from "./backend.ts";
import { engineId, type LeftBehind } from "./left-behind.ts";
import type { Repositories } from "./repositories.ts";
import type { Runtime } from "./runtimes.ts";

const REPORT_MS = 60_000;
/** After a run or an action. Several that end together make one list. */
const SOON_MS = 2_000;

export type SessionFilesOptions = {
  /** Kept open while its store is at work. */
  runtime: Runtime;
  /** The runtime's own. None with `local`. */
  store?: SessionDataStore;
  /** The copies of repositories, which are in the same report: these files may borrow from them. */
  repositories?: Pick<Repositories, "list">;
  /** What is on other engines. */
  left: Pick<LeftBehind, "list" | "has" | "apply">;
  /** Whether a run of this session is on the worker, however far. */
  inUse(sessionId: string): boolean;
  /** There is a new list for the next heartbeat. */
  changed(): void;
  log(...args: unknown[]): void;
  reportMs?: number;
  soonMs?: number;
};

export class SessionFiles {
  readonly #options: SessionFilesOptions;
  #report: SessionDataReport | null = null;
  #last = "";
  #lastAt = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #due = 0;
  #listing = false;
  #applying = false;
  #stopped = false;
  /** When each session last had a run here, and when each list was begun. */
  readonly #usedAt = new Map<string, number>();
  readonly #listedAt = new WeakMap<SessionDataReport, number>();
  /** Give the runtime back, for the work under way. */
  readonly #held = new Set<() => void>();

  constructor(options: SessionFilesOptions) {
    this.#options = options;
    this.#schedule(0);
  }

  /** The list that no heartbeat has delivered yet. */
  get report(): SessionDataReport | undefined {
    return this.#report ?? undefined;
  }

  /** When the list in a report was begun, by `performance.now()`. */
  listedAt(report: SessionDataReport): number {
    return this.#listedAt.get(report) ?? 0;
  }

  /** The server has this one. */
  delivered(report: SessionDataReport): void {
    if (this.#report === report) this.#report = null;
  }

  /** A run begins or ends: what the server says about an earlier report no longer counts for its session. */
  used(sessionId: string): void {
    this.#usedAt.set(sessionId, performance.now());
  }

  /** Something changed. */
  soon(): void {
    this.#schedule(this.#options.soonMs ?? SOON_MS);
  }

  /**
   * Carry the answer to `report` out in the background. What can't be done now
   * (a run has the session, or earlier actions are still under way) is in a later
   * answer again, so nothing is queued.
   */
  apply(report: SessionDataReport, actions: readonly SessionDataAction[]): void {
    const { store, left, runtime, inUse, log } = this.#options;
    if (this.#stopped || this.#applying || !actions.length) return;
    const listedAt = this.listedAt(report);
    this.#applying = true;
    const release = this.#hold(runtime);
    void (async () => {
      // One at a time: packing them all may take hours. Until its turn comes, a
      // session may have had a run whose work the server didn't know of.
      for (const action of actions) {
        if (this.#stopped) break;
        const { sessionId } = action;
        if (inUse(sessionId) || (this.#usedAt.get(sessionId) ?? -1) >= listedAt) continue;
        try {
          if (left.has(action)) await left.apply(action);
          else if (action.engine === this.#engine) await store?.apply([action]);
        } catch (err) {
          log(`Cleaning up session files failed: ${errorMessage(err)}`);
        }
      }
      this.#applying = false;
      release();
      this.soon();
    })();
  }

  /** Packing that is under way is for the store to stop, when its provider closes. */
  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const release of this.#held) release();
  }

  get #engine(): string | undefined {
    const { engine } = this.#options.runtime;
    return engine ? engineId(engine) : undefined;
  }

  #hold(runtime: Runtime): () => void {
    const give = runtime.use();
    const release = () => {
      this.#held.delete(release);
      give();
    };
    this.#held.add(release);
    return release;
  }

  #schedule(ms: number) {
    if (this.#stopped) return;
    const due = Date.now() + ms;
    if (this.#timer && this.#due <= due) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#due = due;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#list();
    }, ms);
  }

  async #list() {
    // The one under way may have looked too early: look again after it.
    if (this.#listing) return this.soon();
    this.#listing = true;
    const { store, repositories, left, runtime, changed, log } = this.#options;
    const release = this.#hold(runtime);
    try {
      const listedAt = performance.now();
      // Before the files: one that a session begins to borrow from in between is in use.
      const copies = await repositories?.list();
      const engine = this.#engine;
      const own = (await store?.list())?.map((item) => ({ ...item, ...(engine && { engine }) }));
      const others = await left.list();
      const found = [...(own ?? []), ...(others ?? [])];
      const items = found.toSorted((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)).slice(0, MAX_SESSION_DATA_ITEMS);
      const text = JSON.stringify([items, copies]);
      // The same list again is only worth sending once a minute: the server's
      // rules go by time.
      const minute = Date.now() - this.#lastAt >= (this.#options.reportMs ?? REPORT_MS);
      // With `local` there is only what was left: nothing to say before somebody
      // looked, and "none" is said once.
      const known = own ? true : others !== undefined && (items.length > 0 || text !== this.#last);
      if (!this.#stopped && known && (minute || text !== this.#last)) {
        this.#last = text;
        this.#lastAt = Date.now();
        const freeBytes = store?.freeBytes?.();
        this.#report = { items, ...(freeBytes !== undefined && { freeBytes }), ...(copies && { copies }) };
        this.#listedAt.set(this.#report, listedAt);
        changed();
      }
    } catch (err) {
      log(`Listing session files failed: ${errorMessage(err)}`);
    } finally {
      this.#listing = false;
      release();
      this.#schedule(this.#options.reportMs ?? REPORT_MS);
    }
  }
}
