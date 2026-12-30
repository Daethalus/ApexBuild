// The workspaces' own images on this worker: pulls or builds what the server
// wants, looks for new commits, and deletes the rest. Design: docs/runtimes.md §4.
//
// One loop does everything, one step at a time, beside the runs. A heartbeat
// only takes the states from memory.
import { setTimeout as sleep } from "node:timers/promises";

import type { ImageReport, WantedImage } from "@apex/protocol/dispatch";
import type { GitAccessResponse } from "@apex/protocol/git";
import type { ImageStore } from "@apex/provider";

import {
  errorMessage,
  RetryableError,
  WorkerAuthError,
  WorkerForbiddenError,
  WorkerProtocolError,
  WorkerTakenOverError,
} from "./backend.ts";
import {
  checkOut,
  findBuildFiles,
  type ImageRepository,
  isNetworkProblem,
  NetworkError,
  newestCommit,
  prepareCheckouts,
} from "./checkout.ts";
import { ImageLog } from "./image-log.ts";
import type { Runtime } from "./runtimes.ts";

/** How often a branch is asked for its newest commit, and the store for what it has. */
const CHECK_MS = 10 * 60_000;
const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 10 * 60_000;
/**
 * A build whose own commands had no network is tried this often. Its message
 * may be the Dockerfile's fault, and a build costs the machine a lot.
 */
const BUILD_TRIES = 3;
/** The last of a log may take this long to be sent. */
const LOG_END_MS = 10_000;
const MAX_ERROR = 300;
/** Runs without an image of their own don't wait longer for an engine that doesn't say what it has. */
const KNOWN_WAIT_MS = 10_000;

export type ImagesOptions = {
  runtime: Runtime;
  store: ImageStore;
  /** For the clones of builds: this worker's own folder. */
  folder: string;
  git(id: string, signal: AbortSignal): Promise<GitAccessResponse>;
  sendLog(id: string, seq: number, text: string, signal: AbortSignal): Promise<void>;
  /** The images of the runs on this worker. */
  inUse(): Iterable<string>;
  changed(): void;
  log(...args: unknown[]): void;
  checkMs?: number;
  retryMinMs?: number;
};

type Entry = {
  wanted: WantedImage;
  /** The store has it, perhaps from an older commit. */
  ready: boolean;
  /** What is being done or went wrong; without meaning for the runs while `ready`. */
  state: "queued" | "preparing" | "failed";
  error?: string;
  commit?: string;
  sizeBytes?: number;
  /** The commit that couldn't be built. It isn't tried again. */
  failedCommit?: string;
  /** When there is something to do for it. */
  dueAt: number;
  /** Failures in a row that the network may be to blame for. */
  retries: number;
};

export class Images {
  readonly #options: ImagesOptions;
  readonly #stopping = new AbortController();
  readonly #entries = new Map<string, Entry>();
  /** Null until the server sent a list: nothing is deleted before. */
  #wanted: readonly WantedImage[] | null = null;
  #storeDueAt = 0;
  #storeRetries = 0;
  /** What the store has was read once, so the states are known. */
  #known = false;
  readonly #since = Date.now();
  #working: { id: string; abort: AbortController } | null = null;
  #wake: (() => void) | null = null;
  readonly #loop: Promise<void>;

  /** `after`: the images of the provider before, which has to end its work first. */
  constructor(options: ImagesOptions, after: Promise<void> = Promise.resolve()) {
    this.#options = options;
    const release = options.runtime.use();
    this.#loop = after
      .then(() => this.#run())
      .catch((err) => options.log(`Looking after the images stopped: ${errorMessage(err)}`))
      .finally(release);
  }

  /**
   * Whether runs may be claimed. Until the server has heard what is here, it goes
   * by what the last provider had, perhaps on another engine, and a run whose
   * image is missing fails.
   */
  get settled(): boolean {
    return this.#known || this.#wanted === null || Date.now() - this.#since >= KNOWN_WAIT_MS;
  }

  /** It pulls or builds one now. */
  get busy(): boolean {
    return this.#working !== null;
  }

  /** For heartbeats. Undefined while it isn't known. */
  report(): ImageReport[] | undefined {
    if (!this.#known) return undefined;
    return [...this.#entries.values()]
      // An earlier version that isn't there won't be made either.
      .filter(({ ready, wanted }) => ready || !wanted.previous)
      .map(({ wanted, ready, state, error, commit, sizeBytes }) => ({
        id: wanted.id,
        // While a new commit is built, or after that failed, runs use the old image.
        state: ready ? "ready" : state,
        ...(error && { error: error.length > MAX_ERROR ? `${error.slice(0, MAX_ERROR - 1)}…` : error }),
        ...(commit && { commit }),
        ...(sizeBytes !== undefined && { sizeBytes }),
      }));
  }

  /** The list of a heartbeat's answer. */
  want(wanted: readonly WantedImage[]): void {
    const same = JSON.stringify(wanted) === JSON.stringify(this.#wanted);
    this.#wanted = wanted;
    if (same) return;
    const before = new Map(this.#entries);
    this.#entries.clear();
    for (const image of wanted) {
      const known = before.get(image.id);
      if (known) known.wanted = image;
      this.#entries.set(image.id, known ?? { wanted: image, ready: false, state: "queued", dueAt: 0, retries: 0 });
    }
    // Not wanted any more, or replaced by a newer version.
    const working = this.#working && this.#entries.get(this.#working.id);
    if (this.#working && (!working || working.wanted.previous)) this.#working.abort.abort();
    // Match the new ones with the store, and delete the others.
    this.#storeDueAt = 0;
    this.#wake?.();
  }

  async stop(): Promise<void> {
    this.#stopping.abort();
    await this.#loop;
  }

  async #run() {
    const { folder, log } = this.#options;
    const { signal } = this.#stopping;
    if (signal.aborted) return;
    await prepareCheckouts(folder);
    while (!signal.aborted) {
      const now = Date.now();
      if (this.#wanted && this.#storeDueAt <= now) {
        await this.#syncStore(this.#wanted);
        continue;
      }
      const entry = this.#known ? this.#next() : undefined;
      if (entry && entry.dueAt <= now) {
        const abort = new AbortController();
        this.#working = { id: entry.wanted.id, abort };
        try {
          await this.#work(entry, AbortSignal.any([signal, abort.signal]));
        } catch (err) {
          // `#work` handles what may go wrong; this keeps the loop from ending or spinning.
          log(`Preparing image ${entry.wanted.id} failed: ${errorMessage(err)}`);
          entry.dueAt = Date.now() + this.#checkMs;
        }
        this.#working = null;
        continue;
      }
      const due = Math.min(entry?.dueAt ?? Infinity, this.#wanted ? this.#storeDueAt : Infinity);
      await this.#sleep(due - now);
    }
  }

  get #checkMs() {
    return this.#options.checkMs ?? CHECK_MS;
  }

  /** What is missing first, in the server's order, then who waited longest. */
  #next(): Entry | undefined {
    const current = [...this.#entries.values()].filter(({ wanted }) => !wanted.previous);
    const now = Date.now();
    return (
      current.find(({ ready, state, dueAt }) => !ready && state !== "failed" && dueAt <= now) ??
      current.reduce<Entry | undefined>((first, entry) => (!first || entry.dueAt < first.dueAt ? entry : first), undefined)
    );
  }

  #pauseAfter(retries: number): number {
    return Math.min((this.#options.retryMinMs ?? RETRY_MIN_MS) * 2 ** retries, RETRY_MAX_MS);
  }

  /** Learn what is there, also after somebody else deleted something, and delete what isn't wanted. */
  async #syncStore(wanted: readonly WantedImage[]) {
    const { store, inUse, log } = this.#options;
    this.#storeDueAt = Date.now() + this.#checkMs;
    try {
      await store.prune(new Set([...wanted.map(({ id }) => id), ...inUse()]));
      const there = new Map((await store.list()).map((image) => [image.id, image]));
      this.#storeRetries = 0;
      for (const [id, entry] of this.#entries) {
        const found = there.get(id);
        if (found && !entry.ready) {
          Object.assign(entry, { ready: true, state: "queued", commit: found.commit, sizeBytes: found.sizeBytes, retries: 0 });
          entry.error = undefined;
          // A branch may have moved while no worker looked.
          entry.dueAt = entry.wanted.source.kind === "dockerfile" ? 0 : Infinity;
        } else if (!found && entry.ready) {
          entry.ready = false;
          entry.dueAt = 0;
        }
      }
      this.#known = true;
      this.#options.changed();
    } catch (err) {
      if (!this.#storeRetries) log(`Looking after the images failed: ${errorMessage(err)}`);
      this.#storeDueAt = Date.now() + this.#pauseAfter(this.#storeRetries++);
    }
  }

  async #work(entry: Entry, signal: AbortSignal) {
    const { source } = entry.wanted;
    try {
      if (source.kind === "registry") {
        await this.#prepare(entry, signal, async (log) => {
          log.say(`Pulling ${source.image}`);
          return { id: entry.wanted.id, kind: "registry", image: source.image };
        });
        entry.dueAt = Infinity;
        return;
      }
      const access = await this.#options.git(entry.wanted.id, signal);
      if (!access.ok) throw new Error(access.error);
      const repository: ImageRepository = { url: access.repository.url, auth: access.auth, branch: source.branch };
      // Only a new commit is a reason to build again.
      if (entry.ready || entry.state === "failed") {
        const commit = await newestCommit(this.#options.folder, repository, signal);
        if (entry.ready && commit === entry.commit) {
          entry.failedCommit = undefined;
          this.#settle(entry, undefined);
          return;
        }
        if (commit === entry.failedCommit) {
          entry.dueAt = Date.now() + this.#checkMs;
          return;
        }
      }
      await this.#build(entry, repository, source, signal);
    } catch (err) {
      if (signal.aborted) return;
      this.#failed(entry, err);
    }
  }

  async #build(
    entry: Entry,
    repository: ImageRepository,
    source: { repository: string; dockerfile: string; context: string },
    signal: AbortSignal
  ) {
    let remove: (() => Promise<void>) | undefined;
    let commit: string | undefined;
    try {
      await this.#prepare(entry, signal, async (log) => {
        if (repository.auth) log.mask(repository.auth.token);
        log.say(`Cloning ${source.repository}${repository.branch ? ` (${repository.branch})` : ""}`);
        const checkout = await checkOut(this.#options.folder, repository, signal);
        remove = checkout.remove;
        commit = checkout.commit;
        // Once this version is there, a new commit builds on its steps.
        const fresh = entry.wanted.fresh === true && !entry.ready;
        log.say(`Building ${source.dockerfile} at ${commit.slice(0, 12)}${fresh ? ", without the build cache" : ""}`);
        const { directory } = checkout;
        const { dockerfile, context } = await findBuildFiles(directory, source);
        return { id: entry.wanted.id, kind: "dockerfile", directory, dockerfile, context, commit, ...(fresh && { fresh }) };
      });
      entry.commit = commit;
      entry.failedCommit = undefined;
      entry.dueAt = Date.now() + this.#checkMs;
    } catch (err) {
      if (signal.aborted) throw err;
      // Before the clone was there it failed at git, which is no commit's fault.
      if (commit && (!isNetworkProblem(errorMessage(err)) || entry.retries + 1 >= BUILD_TRIES)) {
        entry.failedCommit = commit;
        throw new FinalError(errorMessage(err));
      }
      throw err;
    } finally {
      await remove?.();
    }
  }

  /** Pull or build what `request` says, with its log sent to the server. */
  async #prepare(
    entry: Entry,
    signal: AbortSignal,
    request: (log: ImageLog) => Promise<Parameters<ImageStore["prepare"]>[0]>
  ) {
    const { store, sendLog, log: workerLog } = this.#options;
    const { id } = entry.wanted;
    entry.state = "preparing";
    if (!entry.ready) entry.error = undefined;
    this.#options.changed();
    const ending = new AbortController();
    const log = new ImageLog({
      send: (seq, text) => sendLog(id, seq, text, AbortSignal.any([signal, ending.signal])),
      onError: (err) => {
        if (!signal.aborted) workerLog(`Sending the log of image ${id} failed: ${errorMessage(err)}`);
      },
    });
    const started = Date.now();
    try {
      const { sizeBytes } = await store.prepare(await request(log), { log: (text) => log.write(text) }, signal);
      if (signal.aborted) throw new Error("Aborted.");
      entry.sizeBytes = sizeBytes;
      entry.ready = true;
      const seconds = Math.round((Date.now() - started) / 1000);
      log.say(`Ready after ${seconds} s.`);
      workerLog(`Image ${id} is ready after ${seconds} s.`);
      this.#settle(entry, undefined);
    } catch (err) {
      if (!signal.aborted) log.say(`Failed: ${errorMessage(err)}`);
      throw err;
    } finally {
      const timer = setTimeout(() => ending.abort(), LOG_END_MS);
      await log.end();
      clearTimeout(timer);
    }
  }

  #settle(entry: Entry, error: string | undefined) {
    entry.state = "queued";
    entry.error = error;
    entry.retries = 0;
    entry.dueAt = Date.now() + this.#checkMs;
    this.#options.changed();
  }

  #failed(entry: Entry, err: unknown) {
    const message = errorMessage(err);
    const { id, source } = entry.wanted;
    if (mayWorkLater(err)) {
      const pause = this.#pauseAfter(entry.retries++);
      this.#options.log(`Preparing image ${id} failed, trying again in ${Math.round(pause / 1000)} s: ${message}`);
      // One that failed for good stays that: only a look for new commits didn't work.
      if (entry.state !== "failed") {
        entry.state = "queued";
        if (!entry.ready) entry.error = `${message} Trying again.`;
      }
      entry.dueAt = Date.now() + pause;
    } else {
      if (entry.error !== message) this.#options.log(`Preparing image ${id} failed: ${message}`);
      entry.state = "failed";
      entry.error = message;
      entry.retries = 0;
      // A new commit may repair it. For an image from a registry that is a new version.
      entry.dueAt = source.kind === "dockerfile" ? Date.now() + this.#checkMs : Infinity;
    }
    this.#options.changed();
  }

  async #sleep(ms: number) {
    const woken = new AbortController();
    this.#wake = () => woken.abort();
    // `setTimeout` takes no longer times than this, and no infinity.
    const signal = AbortSignal.any([this.#stopping.signal, woken.signal]);
    await sleep(Math.min(Math.max(ms, 1), 60 * 60_000), undefined, { signal }).catch(() => {});
    this.#wake = null;
  }
}

/** A build that isn't tried again, whatever its message sounds like. */
class FinalError extends Error {}

function mayWorkLater(err: unknown): boolean {
  if (err instanceof FinalError) return false;
  // A worker the server refuses hears so from its next heartbeat; it isn't the image's fault.
  const refused = [WorkerAuthError, WorkerForbiddenError, WorkerProtocolError, WorkerTakenOverError];
  return (
    err instanceof RetryableError ||
    err instanceof NetworkError ||
    refused.some((type) => err instanceof type) ||
    isNetworkProblem(errorMessage(err))
  );
}
