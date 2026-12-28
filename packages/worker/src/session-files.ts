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
import type { Runtime } from "./runtimes.ts";

const REPORT_MS = 60_000;
/** After a run or an action. Several that end together make one list. */
const SOON_MS = 2_000;

export type SessionFilesOptions = {
  /** Kept open while its store is at work. */
  runtime: Runtime;
  store: SessionDataStore;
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

  constructor(options: SessionFilesOptions) {
    this.#options = options;
    this.#schedule(0);
  }

  /** The list that no heartbeat has delivered yet. */
  get report(): SessionDataReport | undefined {
    return this.#report ?? undefined;
  }

  /** The server has this one. */
  delivered(report: SessionDataReport): void {
    if (this.#report === report) this.#report = null;
  }

  /** A run ended: its session's files changed. */
  soon(): void {
    this.#schedule(this.#options.soonMs ?? SOON_MS);
  }

  /**
   * Carry the answer out in the background. What can't be done now (a run has
   * the session, or earlier actions are still under way) is in a later answer
   * again, so nothing is queued.
   */
  apply(actions: readonly SessionDataAction[]): void {
    const { store, runtime, inUse, log } = this.#options;
    if (this.#stopped || this.#applying) return;
    const possible = actions.filter(({ sessionId }) => !inUse(sessionId));
    if (!possible.length) return;
    this.#applying = true;
    const release = runtime.use();
    void (async () => {
      try {
        await store.apply(possible);
      } catch (err) {
        log(`Cleaning up session files failed: ${errorMessage(err)}`);
      }
      this.#applying = false;
      release();
      this.soon();
    })();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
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
    const { store, runtime, changed, log } = this.#options;
    const release = runtime.use();
    try {
      const found = await store.list();
      const items = found.toSorted((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)).slice(0, MAX_SESSION_DATA_ITEMS);
      const text = JSON.stringify(items);
      // The same list again is only worth sending once a minute: the server's
      // rules go by time.
      const minute = Date.now() - this.#lastAt >= (this.#options.reportMs ?? REPORT_MS);
      if (!this.#stopped && (minute || text !== this.#last)) {
        this.#last = text;
        this.#lastAt = Date.now();
        const freeBytes = store.freeBytes?.();
        this.#report = { items, ...(freeBytes !== undefined && { freeBytes }) };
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
