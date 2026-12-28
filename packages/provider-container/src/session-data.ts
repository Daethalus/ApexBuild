// The files of sessions between their runs (docs/runtimes.md §5), kept in the
// engine's volumes and nowhere else:
//
//   <prefix>-files-<session>     mounted at /workspace
//   <prefix>-archive-<session>   files.tar.zst, once it is complete
//
// Which one counts, after a crash at any point:
//
//   files only                   the files
//   archive only                 the archive
//   both, archive incomplete     the files: packing was cut off
//   both, archive complete       the archive: either packing finished and the
//                                files weren't deleted yet (both are the same),
//                                or unpacking was cut off (the files are partial)
//
// So a run must never write to the files while a complete archive is there:
// it starts only after the archive is gone.
import type { SessionDataAction, SessionDataItem } from "@apex/protocol/dispatch";
import { MAX_SESSION_DATA_ITEMS } from "@apex/protocol/dispatch";
import { EngineError } from "@apex/provider/engine";
import type { SessionDataStore } from "@apex/provider";

import { delay, errorText } from "./engine.ts";
import { guestFile, runHelper, RUNTIME_NODE, type HelperContext } from "./helper.ts";
import { createVolume, listVolumes, ownVolume, prefixOf, removeVolume, SESSION_KIND_LABEL, SESSION_LABEL, volumeLabels } from "./names.ts";
import { deleteContainerCopies } from "./repository-copies.ts";
import { actionsFor, SandboxVolumes } from "./sandbox-volumes.ts";

const PACK_TIMEOUT_MS = 6 * 60 * 60_000;
const MEASURE_TIMEOUT_MS = 30 * 60_000;
/** Sessions measured by one helper container. */
const MEASURE_BATCH = 25;
/** An earlier attempt's container may need a moment to go. */
const RUN_WAIT_MS = 30_000;
/** An engine that doesn't answer must not keep the worker from stopping. */
const CLOSE_WAIT_MS = 30_000;

type Hold = { by: "run" | "maintenance"; abort: AbortController; done: Promise<void>; release(): void };

/**
 * Who has which session. Shared by the providers of this process: after a
 * change of settings the old one's runs go on beside the new one's.
 */
const holds = new Map<string, Hold>();
/** Helpers that measure, and so keep volumes from being deleted. */
const measurements = new Set<{ keys: ReadonlySet<string>; abort: AbortController; done: Promise<void> }>();

export type SessionFiles = {
  /** `create` options that mount them. */
  volume: string;
  /** After the run's container is gone. Idempotent. */
  release(): void;
};

export type SessionDataOptions = HelperContext & {
  /**
   * ApexBuild's image, by id. Null: it isn't on this machine, so nothing is
   * measured or packed. Listing and deleting need only the engine.
   */
  image: string | null;
  runtime: readonly string[];
  /** No run gets a container here any more: the copies of repositories go with the last of these files. */
  unused?: true;
  /** For tests. */
  measureDelayMs?: number;
  runWaitMs?: number;
};

/**
 * One store of a provider's own files and the other kind's, which stay when a
 * worker's sandbox is turned on or off. A session may have files of both. They
 * are two items: what one run pushed says nothing about the other's files.
 */
export function bothKinds(own: SessionDataStore, other: SessionDataStore): SessionDataStore {
  return {
    async list() {
      return [...(await own.list()), ...(await other.list())].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)).slice(0, MAX_SESSION_DATA_ITEMS);
    },
    async apply(actions) {
      await own.apply(actions);
      await other.apply(actions);
    },
    freeBytes: () => own.freeBytes?.() ?? other.freeBytes?.(),
  };
}

export const isSessionId = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value);

export class SessionVolumes implements SessionDataStore {
  /**
   * What the worker keeps on an engine it doesn't run agents with any more, of
   * both kinds. `close` it before a provider is made for that engine.
   */
  static leftOn(options: SessionDataOptions): SessionDataStore & { close(): Promise<void>; deleteImages(): Promise<void>; deleteCopies(): Promise<void> } {
    const { engine, owner, log, image } = options;
    const volumes = new SessionVolumes({ ...options, unused: true });
    const sandboxes = new SandboxVolumes({ engine, owner, log, image });
    return {
      ...bothKinds(volumes, sandboxes),
      deleteImages: () => sandboxes.deleteImages(),
      /** Those of repositories. Only without session files of either kind. */
      deleteCopies: async () => {
        await deleteContainerCopies(options);
        await sandboxes.deleteCopies();
      },
      close: async () => {
        await Promise.all([volumes.close(), sandboxes.close()]);
      },
    };
  }

  readonly #options: SessionDataOptions;
  readonly #prefix: string;
  /** Bytes by session, as measured last. */
  readonly #sizes = new Map<string, number>();
  /** Sessions whose files changed, or were never measured. */
  readonly #unmeasured = new Set<string>();
  #free: number | undefined;
  #lastList: SessionDataItem[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #measuring: Promise<void> | undefined;
  readonly #maintenance = new Set<Hold>();
  #closed = false;

  constructor(options: SessionDataOptions) {
    this.#options = options;
    this.#prefix = prefixOf(options.owner);
  }

  #files = (id: string): string => `${this.#prefix}-files-${id}`;
  #archive = (id: string): string => `${this.#prefix}-archive-${id}`;
  #key = (id: string): string => `${this.#prefix}/${id}`;

  // ---- Holding a session --------------------------------------------------

  /** Take it now, or null when somebody has it. */
  #take(id: string, by: Hold["by"]): Hold | null {
    const key = this.#key(id);
    if (holds.has(key)) return null;
    let finish!: () => void;
    const hold: Hold = {
      by,
      abort: new AbortController(),
      done: new Promise((resolve) => {
        finish = resolve;
      }),
      release: () => {
        if (holds.get(key) === hold) holds.delete(key);
        this.#maintenance.delete(hold);
        finish();
      },
    };
    holds.set(key, hold);
    if (by === "maintenance") this.#maintenance.add(hold);
    return hold;
  }

  /** A run goes before packing, whose files are still whole. An earlier run gets a moment to end. */
  async #takeForRun(id: string, signal: AbortSignal): Promise<Hold> {
    const deadline = Date.now() + (this.#options.runWaitMs ?? RUN_WAIT_MS);
    for (;;) {
      if (signal.aborted) throw new Error("The sandbox creation was aborted.");
      const hold = this.#take(id, "run");
      if (hold) return hold;
      const other = holds.get(this.#key(id))!;
      if (other.by === "maintenance") other.abort.abort();
      else if (Date.now() >= deadline) throw new Error("The session's files are still used by its earlier run.");
      await Promise.race([other.done, delay(200)]);
    }
  }

  // ---- What there is ------------------------------------------------------

  #helper(args: string[], volumes: string[], signal?: AbortSignal, timeoutMs = PACK_TIMEOUT_MS) {
    const { image, runtime } = this.#options;
    if (image === null) throw new Error("ApexBuild's image isn't on this machine.");
    return runHelper(this.#options, {
      image,
      entrypoint: RUNTIME_NODE,
      args: [guestFile("files.mjs"), ...args],
      options: [...runtime, ...volumes.flatMap((volume) => ["--volume", volume])],
      timeoutMs,
      // A packing that went on beside a run would save an older state.
      untilGone: true,
      ...(signal && { signal }),
    });
  }

  async #isComplete(id: string, signal?: AbortSignal): Promise<boolean> {
    const { stdout } = await this.#helper(["state"], [`${this.#archive(id)}:/archive:ro`], signal, 5 * 60_000);
    return (JSON.parse(stdout) as { complete: boolean }).complete;
  }

  #exists = (name: string): Promise<boolean> => ownVolume(this.#options.engine, this.#options.owner, name);

  async #create(name: string, id: string, role: "session" | "archive", kind?: string): Promise<void> {
    const labels = volumeLabels(role, { [SESSION_LABEL]: id, ...(kind && { [SESSION_KIND_LABEL]: kind }) });
    await createVolume(this.#options.engine, this.#options.owner, name, labels);
  }

  /** Only while the session is held. */
  async #remove(name: string, id: string): Promise<void> {
    for (const measurement of measurements) {
      if (!measurement.keys.has(this.#key(id))) continue;
      measurement.abort.abort();
      await measurement.done;
    }
    await removeVolume(this.#options.engine, this.#options.owner, name);
  }

  // ---- For a run ----------------------------------------------------------

  /** The session's files, unpacked, for one run alone. */
  async open(session: { id: string; kind: string }, signal: AbortSignal): Promise<SessionFiles> {
    const { id, kind } = session;
    if (!isSessionId(id)) throw new Error(`"${id}" isn't a session id.`);
    const hold = await this.#takeForRun(id, signal);
    try {
      await this.#ready(id, kind, signal);
    } catch (error) {
      hold.release();
      throw error;
    }
    let released = false;
    return {
      // `nocopy`: files the image has at /workspace stay out of the session's.
      volume: `${this.#files(id)}:/workspace:nocopy`,
      release: () => {
        if (released) return;
        released = true;
        hold.release();
        this.#unmeasured.add(id);
        this.#schedule();
      },
    };
  }

  async #ready(id: string, kind: string, signal: AbortSignal): Promise<void> {
    const { log } = this.#options;
    const [files, archive] = [this.#files(id), this.#archive(id)];
    if (await this.#exists(archive)) {
      if (await this.#isComplete(id, signal)) {
        await this.#remove(files, id);
        await this.#create(files, id, "session", kind);
        log(`Unpacking the files of session ${id}.`);
        try {
          await this.#helper(["unpack"], [`${archive}:/archive:ro`, `${files}:/files`], signal);
        } catch (error) {
          if (!(error instanceof EngineError && error.code === 4)) throw new Error(`Couldn't unpack the session's files: ${errorText(error)}`);
          // They are a cache: better to clone again than never to run again.
          log(`The packed files of session ${id} are damaged; it starts without them.`);
          await this.#remove(files, id);
        }
      }
      // Gone before the run writes its first file, or the next start would
      // take the archive for the newer one.
      await this.#remove(archive, id);
    }
    if (!(await this.#exists(files))) await this.#create(files, id, "session", kind);
  }

  // ---- For the server's actions -------------------------------------------

  async apply(actions: readonly SessionDataAction[]): Promise<void> {
    for (const { sessionId: id, action } of actionsFor("container", actions)) {
      if (this.#closed) return;
      if (!isSessionId(id) || (action === "compact" && this.#options.image === null)) continue;
      const hold = this.#take(id, "maintenance");
      // The server asks again.
      if (!hold) continue;
      try {
        if (action === "delete") {
          // The files first: alone, a half unpacked directory would count as whole.
          await this.#remove(this.#files(id), id);
          await this.#remove(this.#archive(id), id);
          this.#sizes.delete(id);
        } else {
          await this.#compact(id, hold.abort.signal);
        }
      } catch (error) {
        if (!hold.abort.signal.aborted) this.#options.log(`Couldn't ${action} the files of session ${id}: ${errorText(error)}`);
      } finally {
        hold.release();
      }
    }
  }

  async #compact(id: string, signal: AbortSignal): Promise<void> {
    const [files, archive] = [this.#files(id), this.#archive(id)];
    if (!(await this.#exists(files))) return;
    if (await this.#exists(archive)) {
      if (await this.#isComplete(id, signal)) return this.#remove(files, id);
      await this.#remove(archive, id);
    }
    await this.#create(archive, id, "archive");
    let bytes: number;
    try {
      const { stdout } = await this.#helper(["pack"], [`${files}:/files:ro`, `${archive}:/archive`], signal);
      const said = JSON.parse(stdout) as { bytes: number; free: number };
      bytes = said.bytes;
      this.#free = said.free;
    } catch (error) {
      // The disk may be full. With a new look at it the server deletes instead.
      if (!signal.aborted) this.#unmeasured.add(id);
      // Unless it was complete after all; then the next one to look sees that.
      if (!(await this.#isComplete(id).catch(() => true))) await this.#remove(archive, id).catch(() => {});
      throw error;
    }
    await this.#remove(files, id);
    this.#sizes.set(id, bytes);
    this.#unmeasured.delete(id);
  }

  // ---- For the report -----------------------------------------------------

  freeBytes(): number | undefined {
    return this.#free;
  }

  async #states(): Promise<Map<string, SessionDataItem["state"]>> {
    const states = new Map<string, SessionDataItem["state"]>();
    const [files, archive] = [this.#files(""), this.#archive("")];
    for (const name of await listVolumes(this.#options.engine, this.#options.owner)) {
      if (name.startsWith(files)) states.set(name.slice(files.length), "ready");
      else if (name.startsWith(archive) && !states.has(name.slice(archive.length))) states.set(name.slice(archive.length), "compacted");
    }
    return states;
  }

  async list(): Promise<SessionDataItem[]> {
    let states: Map<string, SessionDataItem["state"]>;
    try {
      states = await this.#states();
      if (this.#options.unused && !states.size) await deleteContainerCopies(this.#options);
    } catch (error) {
      this.#options.log(`Couldn't list the sessions' files: ${errorText(error)}`);
      return this.#lastList;
    }
    const items: SessionDataItem[] = [];
    for (const [sessionId, state] of states) {
      const bytes = this.#sizes.get(sessionId);
      if (bytes === undefined) this.#unmeasured.add(sessionId);
      items.push({
        sessionId,
        isolation: "container",
        state,
        ...(bytes !== undefined && { bytes }),
        ...(holds.has(this.#key(sessionId)) && { busy: true as const }),
      });
    }
    for (const id of this.#sizes.keys()) if (!states.has(id)) this.#sizes.delete(id);
    items.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
    this.#lastList = items.slice(0, MAX_SESSION_DATA_ITEMS);
    this.#schedule();
    return this.#lastList;
  }

  // ---- Sizes, in the background -------------------------------------------

  #schedule(): void {
    if (this.#closed || this.#options.image === null || this.#timer || this.#measuring || !this.#unmeasured.size) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#measuring = this.#measure()
        .catch((error) => this.#options.log(`Couldn't measure the sessions' files: ${errorText(error)}`))
        .then((worked) => {
          this.#measuring = undefined;
          // After a failure the next report starts it again.
          if (worked) this.#schedule();
        });
    }, this.#options.measureDelayMs ?? 5_000);
    this.#timer.unref();
  }

  async #measure(): Promise<boolean> {
    const free = [...this.#unmeasured].filter((id) => !holds.has(this.#key(id)));
    const ids = free.slice(0, MEASURE_BATCH);
    if (!ids.length) return false;
    let finish!: () => void;
    const measurement = {
      keys: new Set(ids.map(this.#key)),
      abort: new AbortController(),
      done: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    };
    // Before the volumes are listed: mounting one that was deleted in between
    // would make it anew, empty and without labels.
    measurements.add(measurement);
    try {
      const states = await this.#states();
      const here = ids.filter((id) => states.has(id) && !holds.has(this.#key(id)));
      for (const id of ids) if (!states.has(id)) this.#unmeasured.delete(id);
      if (!here.length) return this.#unmeasured.size > 0 && ids.length > 0 && free.length > ids.length;
      const volumes = here.map((id, index) => `${states.get(id) === "ready" ? this.#files(id) : this.#archive(id)}:/measure/${index}:ro`);
      for (const id of here) this.#unmeasured.delete(id);
      try {
        const { stdout } = await this.#helper(["measure", String(here.length)], volumes, measurement.abort.signal, MEASURE_TIMEOUT_MS);
        const { sizes, free } = JSON.parse(stdout) as { sizes: (number | null)[]; free: number };
        this.#free = free;
        here.forEach((id, index) => {
          const bytes = sizes[index];
          if (typeof bytes === "number") this.#sizes.set(id, bytes);
        });
        return true;
      } catch (error) {
        for (const id of here) this.#unmeasured.add(id);
        if (measurement.abort.signal.aborted) return false;
        throw error;
      }
    } finally {
      measurements.delete(measurement);
      finish();
    }
  }

  /** Stop packing and measuring. What was cut off is sorted out by whoever looks next. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#timer);
    const maintenance = [...this.#maintenance];
    for (const hold of maintenance) hold.abort.abort();
    for (const { keys, abort } of measurements) if ([...keys].some((key) => key.startsWith(`${this.#prefix}/`))) abort.abort();
    await Promise.race([Promise.all([...maintenance.map((hold) => hold.done), this.#measuring]), new Promise((resolve) => setTimeout(resolve, CLOSE_WAIT_MS).unref())]);
  }
}
