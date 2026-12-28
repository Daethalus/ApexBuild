// The copies of repositories on this worker (docs/runtimes.md §5): made and
// brought up to date beside the runs, one at a time, when a run that may use
// them is claimed. So a worker that has nothing to do downloads nothing, and no
// run ever waits: it borrows from the copy as it is, or clones without one.
import type { ClaimedRepository, RepositoryCopy } from "@apex/protocol/dispatch";
import type { GitAccessResponse } from "@apex/protocol/git";
import type { RepositoryStore } from "@apex/provider";

import { errorMessage } from "./backend.ts";
import type { Runtime } from "./runtimes.ts";

/** A copy isn't brought up to date again before this, nor tried again after a failure. */
const FRESH_MS = 5 * 60_000;

export type RepositoriesOptions = {
  /** Kept open while its store is at work. */
  runtime: Runtime;
  store: RepositoryStore;
  /** Access to read a repository, on behalf of the person of a run that got it. */
  git(runId: string, repositoryId: string, signal: AbortSignal): Promise<GitAccessResponse>;
  /** There is something new for the next report. */
  changed(): void;
  log(...args: unknown[]): void;
  freshMs?: number;
};

export class Repositories {
  readonly #options: RepositoriesOptions;
  readonly #stopping = new AbortController();
  /** What to update, and the last run on whose behalf. */
  readonly #due = new Map<string, string>();
  readonly #triedAt = new Map<string, number>();
  /** When a run last got each: a decision about an earlier report doesn't count then. */
  readonly #usedAt = new Map<string, number>();
  #working = false;
  #removing = false;

  constructor(options: RepositoriesOptions) {
    this.#options = options;
  }

  /** A run was claimed. */
  claimed(runId: string, repositories: readonly ClaimedRepository[]): void {
    for (const { id, update } of repositories) {
      this.#usedAt.set(id, performance.now());
      const tried = this.#triedAt.get(id);
      if (update && (tried === undefined || performance.now() - tried >= (this.#options.freshMs ?? FRESH_MS))) this.#due.set(id, runId);
    }
    void this.#work();
  }

  /** For the report. Undefined while it can't be told. */
  async list(): Promise<RepositoryCopy[] | undefined> {
    try {
      return await this.#options.store.list(this.#stopping.signal);
    } catch (err) {
      if (!this.#stopping.signal.aborted) this.#options.log(`Listing the copies of repositories failed: ${errorMessage(err)}`);
      return undefined;
    }
  }

  /** What the server answered to a report whose list was begun at `listedAt`. */
  async remove(ids: readonly string[], listedAt: number): Promise<void> {
    const { store, runtime, changed, log } = this.#options;
    if (this.#removing || this.#stopping.signal.aborted) return;
    this.#removing = true;
    const release = runtime.use();
    try {
      for (const id of ids) {
        if (this.#stopping.signal.aborted) return;
        if (this.#due.has(id) || (this.#usedAt.get(id) ?? -1) >= listedAt) continue;
        try {
          await store.remove(id);
          this.#triedAt.delete(id);
        } catch (err) {
          log(`Deleting the copy of repository ${id} failed: ${errorMessage(err)}`);
        }
      }
    } finally {
      this.#removing = false;
      release();
      changed();
    }
  }

  /** Never rejects. An update that is cut off goes on from what is there the next time. */
  async #work(): Promise<void> {
    if (this.#working || !this.#due.size || this.#stopping.signal.aborted) return;
    this.#working = true;
    const { runtime, store, git, changed, log } = this.#options;
    const { signal } = this.#stopping;
    const release = runtime.use();
    try {
      for (let next = this.#next(); next && !signal.aborted; next = this.#next()) {
        const [id, runId] = next;
        let name = id;
        try {
          const access = await git(runId, id, signal);
          // The run is over, or its person can't read it any more. The next one asks again.
          if (!access.ok) continue;
          name = access.repository.name;
          this.#triedAt.set(id, performance.now());
          const begun = performance.now();
          await store.update({ id, url: access.repository.url, auth: access.auth }, signal);
          log(`The copy of ${name} is up to date (${Math.round(performance.now() - begun)} ms).`);
          changed();
        } catch (err) {
          if (!signal.aborted) log(`Updating the copy of ${name} failed, runs download what they need themselves: ${errorMessage(err)}`);
        }
      }
    } finally {
      this.#working = false;
      release();
    }
  }

  #next(): [id: string, runId: string] | undefined {
    const [next] = this.#due;
    if (next) this.#due.delete(next[0]);
    return next;
  }

  stop(): void {
    this.#stopping.abort();
  }
}
