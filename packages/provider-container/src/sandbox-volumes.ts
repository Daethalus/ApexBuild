// What BoxLite's helper keeps in the engine (docs/runtimes.md §6), seen by a
// worker that has the sandbox turned off: its images go, and its sessions'
// files follow the server's rules like all others. For that BoxLite doesn't
// have to run: an ordinary container without network does the work, with the
// same code and in the same volume.
//
// Only one may have the volumes. `claimSandboxVolumes` is for BoxLite's helper,
// and goes before everything here.
import type { SessionDataAction, SessionDataItem } from "@apex/protocol/dispatch";
import type { SessionDataStore } from "@apex/provider";

import { errorText } from "./engine.ts";
import { runHelper, type HelperContext } from "./helper.ts";
import { ownVolume, prefixOf, removeVolume, type Owner } from "./names.ts";
import { sandboxCopiesVolume } from "./repository-copies.ts";

/** Where the sessions' volume is mounted, here and in BoxLite's helper. */
export const SANDBOX_FILES_MOUNT = "/boxlite/sessions";
/**
 * In ApexBuild's image, from provider-boxlite's host/session-files-command.ts.
 * Takes the server's actions as JSON on stdin, and prints `Said`.
 */
export const SANDBOX_FILES_COMMAND = "/app/boxlite/session-files-command.js";
type Said = { sessions: SessionDataItem[]; freeBytes: number };

const WORK_TIMEOUT_MS = 6 * 60 * 60_000;
/** An engine that doesn't answer must not keep the worker from stopping. */
const CLOSE_WAIT_MS = 30_000;
/** After a failure: a container every minute would help nobody. */
const RETRY_MS = 10 * 60_000;

/** `home`: BoxLite's own directory with the converted images. `files`: the sessions'. */
export const sandboxVolumes = (owner: Owner): { home: string; files: string } => ({
  home: `${prefixOf(owner)}-sandbox-home`,
  files: `${prefixOf(owner)}-sandbox-files`,
});

type What = "home" | "files";
type Work = { abort: AbortController; done: Promise<void> };
/** Per worker, shared by the providers of this process. */
type Use = { claims: number; /** Counts the claims there were. */ epoch: number; work: Map<What, Work> };
const uses = new Map<string, Use>();

function useOf(owner: Owner): Use {
  const key = prefixOf(owner);
  let use = uses.get(key);
  if (!use) uses.set(key, (use = { claims: 0, epoch: 0, work: new Map() }));
  return use;
}

/** Take both volumes for BoxLite's helper, once whoever works on them has stopped. The result gives them back. */
export async function claimSandboxVolumes(owner: Owner): Promise<() => void> {
  const use = useOf(owner);
  use.claims++;
  use.epoch++;
  const work = [...use.work.values()];
  for (const { abort } of work) abort.abort();
  await Promise.all(work.map(({ done }) => done));
  let claimed = true;
  return () => {
    if (claimed) use.claims--;
    claimed = false;
  };
}

export type SandboxVolumesOptions = HelperContext & {
  /** ApexBuild's image, by id. Null: it isn't on this machine, so nothing can look at the files. */
  image: string | null;
};

/** The actions for the copies of one kind. One that names no kind is about both. */
export const actionsFor = (isolation: "container" | "vm", actions: readonly SessionDataAction[]): SessionDataAction[] =>
  actions.filter((action) => (action.isolation ?? isolation) === isolation);

/** The sandboxes' side of `SessionDataStore`, for the container provider. */
export class SandboxVolumes implements SessionDataStore {
  readonly #options: SandboxVolumesOptions;
  readonly #use: Use;
  /** What there was after `#epoch` claims. Only this process changes it, so it is asked for once. */
  #items: SessionDataItem[] = [];
  #epoch = -1;
  #free: number | undefined;
  #retryAt = 0;
  readonly #mine = new Set<Work>();
  #closed = false;

  constructor(options: SandboxVolumesOptions) {
    this.#options = options;
    this.#use = useOf(options.owner);
  }

  /** Nothing while a sandbox provider is still at work: then they are its own. */
  async list(): Promise<SessionDataItem[]> {
    if (this.#use.claims || this.#options.image === null) return [];
    if (this.#epoch !== this.#use.epoch) {
      // The next report has it.
      if (Date.now() >= this.#retryAt) void this.#files([]);
      return [];
    }
    return this.#items;
  }

  freeBytes(): number | undefined {
    return this.#free;
  }

  async apply(actions: readonly SessionDataAction[]): Promise<void> {
    if (this.#epoch !== this.#use.epoch) return;
    const here = new Map(this.#items.map((item) => [item.sessionId, item.state]));
    const possible = actionsFor("vm", actions).filter(({ sessionId, action }) => here.has(sessionId) && (action === "delete" || here.get(sessionId) === "ready"));
    if (possible.length) await this.#files(possible);
  }

  /** The converted images: gigabytes, and made again from the engine's when they are needed. */
  async deleteImages(): Promise<void> {
    await this.#exclusive("home", async () => {
      const { engine, owner, log } = this.#options;
      const { home } = sandboxVolumes(owner);
      if (!(await ownVolume(engine, owner, home))) return;
      await removeVolume(engine, owner, home, 1);
      log("Deleted the images of the sandboxes, which are turned off.");
    });
  }

  /** The copies of repositories, when there are no sessions' files that borrow from them. */
  async deleteCopies(): Promise<void> {
    await this.#exclusive("files", () => removeVolume(this.#options.engine, this.#options.owner, sandboxCopiesVolume(this.#options.owner), 1));
  }

  /** Carry the actions out, and see what is left. The volume goes with the last session in it, and the copies of repositories with it. */
  async #files(actions: SessionDataAction[]): Promise<void> {
    const { epoch } = this.#use;
    await this.#exclusive("files", async (signal) => {
      const { engine, owner, image } = this.#options;
      if (image === null) return;
      const { files } = sandboxVolumes(owner);
      let said: Said | undefined;
      if (await ownVolume(engine, owner, files)) {
        const { stdout } = await runHelper(this.#options, {
          image,
          entrypoint: "node",
          args: [SANDBOX_FILES_COMMAND],
          options: ["--volume", `${files}:${SANDBOX_FILES_MOUNT}`],
          input: JSON.stringify(actions),
          timeoutMs: WORK_TIMEOUT_MS,
          signal,
          // BoxLite's helper may be waiting for the volume.
          untilGone: true,
        });
        said = JSON.parse(stdout) as Said;
        this.#free = said.freeBytes;
        if (!said.sessions.length) await removeVolume(engine, owner, files, 1);
      }
      if (!said?.sessions.length) await removeVolume(engine, owner, sandboxCopiesVolume(owner), 1);
      this.#items = (said?.sessions ?? []).map((item) => ({ ...item, isolation: "vm" }));
      this.#epoch = epoch;
    });
  }

  /** Do something with one of the volumes while nobody else does. Never rejects. */
  async #exclusive(what: What, action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const use = this.#use;
    if (this.#closed || use.claims || use.work.has(what)) return;
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const work: Work = { abort: new AbortController(), done };
    use.work.set(what, work);
    this.#mine.add(work);
    try {
      await action(work.abort.signal);
    } catch (error) {
      if (!work.abort.signal.aborted) {
        this.#retryAt = Date.now() + RETRY_MS;
        this.#options.log(`Couldn't tidy up what sandboxes left: ${errorText(error)}`);
      }
      // What was done before it stopped isn't known.
      if (what === "files") this.#epoch = -1;
    } finally {
      use.work.delete(what);
      this.#mine.delete(work);
      resolve();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const work = [...this.#mine];
    for (const { abort } of work) abort.abort();
    await Promise.race([Promise.all(work.map(({ done }) => done)), new Promise((resolve) => setTimeout(resolve, CLOSE_WAIT_MS).unref())]);
  }
}
