// The worker's copies of repositories (docs/runtimes.md §5): bare clones with
// everything in them. A run gets those its person may read, mounted read-only,
// and its clones borrow from them instead of downloading the same again.
//
// Containers and sandboxes don't share them, like session files:
//
//   <prefix>-repository-<id>          one volume per copy: a run gets some of them
//   <prefix>-sandbox-repositories     one volume with all, because BoxLite's helper
//                                     can't get another while it runs
//
// Only short containers from ApexBuild's image write to them (`guest/copies.mjs`).
// Clones that borrow from a copy are broken without it. So one is deleted only
// when the server says that no session's files need it, or, when the kind isn't
// in use any more, with the last session's files of that kind.
import { gitEnv } from "@apex/git";
import type { RepositoryStore, RepositoryUpdate } from "@apex/provider";
import type { RepositoryCopy } from "@apex/protocol/dispatch";

import { containerEnvironment, extraCertificates } from "./environment.ts";
import { errorText } from "./engine.ts";
import { guestFile, runHelper, RUNTIME_NODE, type HelperContext } from "./helper.ts";
import { createVolume, listVolumes, prefixOf, removeVolume, volumeLabels, type Owner } from "./names.ts";

/**
 * Where a container finds them; `guest/launch.mjs` tells the runner. Not below
 * the runtime's volume: a read-only one can't get mounts inside.
 */
const COPIES_DIR = "/opt/apex-repositories";

const CLONE_TIMEOUT_MS = 60 * 60_000;
const REPOSITORY_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const sandboxCopiesVolume = (owner: Owner): string => `${prefixOf(owner)}-sandbox-repositories`;
const copyVolumePrefix = (owner: Owner): string => `${prefixOf(owner)}-repository-`;

export type RepositoryCopiesOptions = HelperContext & {
  /** ApexBuild's image, by id: it has git. */
  image: string;
  runtime: readonly string[];
  kind: "container" | "vm";
  /** The worker's environment, for its proxy. */
  env: Readonly<Record<string, string | undefined>>;
};

/** Who uses or changes a copy, by its volume and id. Shared by the providers of this process. */
type Use = { runs: number; work: Promise<void> | null; /** The work is its deletion. */ removing: boolean };
const uses = new Map<string, Use>();

export type CopiesInUse = {
  /** Those of the ones asked for that are there. */
  ids: string[];
  /** `create` options that mount them. Of containers only. */
  options: string[];
  /** After the run's container is gone. Idempotent. */
  release(): void;
};

export class RepositoryCopies implements RepositoryStore {
  readonly #options: RepositoryCopiesOptions;
  /** What is there and complete. */
  readonly #known = new Map<string, RepositoryCopy>();
  /** Asked for once: after that only this process changes it. */
  #listed = false;

  constructor(options: RepositoryCopiesOptions) {
    this.#options = options;
  }

  #volume = (id: string): string =>
    this.#options.kind === "vm" ? sandboxCopiesVolume(this.#options.owner) : `${copyVolumePrefix(this.#options.owner)}${id}`;

  #use(id: string): Use {
    const key = `${this.#volume(id)}/${id}`;
    let use = uses.get(key);
    if (!use) uses.set(key, (use = { runs: 0, work: null, removing: false }));
    return use;
  }

  /** The ids that have a volume, whether what is in it is complete or not. Null: they share one. */
  async #volumes(): Promise<Set<string> | null> {
    const { engine, owner, kind } = this.#options;
    if (kind === "vm") return null;
    const start = copyVolumePrefix(owner);
    return new Set((await listVolumes(engine, owner)).flatMap((name) => (name.startsWith(start) ? [name.slice(start.length)] : [])));
  }

  #helper(args: string[], volumes: string[], more: { input?: string; network?: "default"; signal?: AbortSignal; timeoutMs?: number } = {}) {
    const { image, runtime } = this.#options;
    return runHelper(this.#options, {
      image,
      entrypoint: RUNTIME_NODE,
      args: [guestFile("copies.mjs"), ...args],
      options: [...runtime, ...volumes.flatMap((volume) => ["--volume", volume])],
      // The next one would write to the same files.
      untilGone: true,
      ...more,
    });
  }

  async list(signal?: AbortSignal): Promise<RepositoryCopy[]> {
    if (!this.#listed) {
      for (const { complete, ...copy } of await this.#look(signal)) {
        // One that was updated meanwhile is known better.
        if (complete && !this.#known.has(copy.id)) this.#known.set(copy.id, copy);
        // Cut off in its first clone: nothing borrows from it, and it is begun again when it is needed.
        if (!complete && !this.#known.has(copy.id) && !this.#use(copy.id).work) await this.remove(copy.id);
      }
      this.#listed = true;
    }
    return [...this.#known.values()];
  }

  async #look(signal?: AbortSignal): Promise<(RepositoryCopy & { complete: boolean })[]> {
    const { engine, owner } = this.#options;
    const ids = await this.#volumes();
    const shared = sandboxCopiesVolume(owner);
    const mounts = ids
      ? [...ids].map((id) => `${this.#volume(id)}:/copies/${id}:ro`)
      : (await listVolumes(engine, owner)).includes(shared)
        ? [`${shared}:/copies:ro`]
        : [];
    if (!mounts.length) return [];
    const { stdout } = await this.#helper(["list"], mounts, { ...(signal && { signal }), timeoutMs: 10 * 60_000 });
    return (JSON.parse(stdout) as (RepositoryCopy & { complete: boolean })[]).filter(({ id }) => REPOSITORY_ID.test(id));
  }

  /** One at a time per copy. */
  async #work(id: string, action: () => Promise<void>): Promise<void> {
    const use = this.#use(id);
    while (use.work) await use.work;
    const { promise, resolve } = Promise.withResolvers<void>();
    use.work = promise;
    try {
      await action();
    } finally {
      use.work = null;
      resolve();
    }
  }

  async update({ id, url, auth }: RepositoryUpdate, signal: AbortSignal): Promise<void> {
    if (!REPOSITORY_ID.test(id)) throw new Error(`"${id}" isn't a repository's id.`);
    const { engine, owner, kind, env, log } = this.#options;
    await this.#work(id, async () => {
      signal.throwIfAborted();
      const volume = this.#volume(id);
      await createVolume(engine, owner, volume, volumeLabels("repository"));
      // The worker's own proxy and certificates, but none of its credentials.
      const { HTTP_PROXY, HTTPS_PROXY, NO_PROXY, APEX_GIT_ALLOWED_PROTOCOLS } = containerEnvironment(env);
      const passed = { HTTP_PROXY, HTTPS_PROXY, NO_PROXY, http_proxy: HTTP_PROXY, https_proxy: HTTPS_PROXY, no_proxy: NO_PROXY };
      const git = gitEnv(
        // No directory at all: git finds no hooks there.
        { hooksDir: "/dev/null", ...(auth && { auth: { origin: new URL(url).origin, ...auth } }) },
        { ...passed, APEX_GIT_ALLOWED_PROTOCOLS }
      );
      const certificates = extraCertificates(env, log);
      const { stdout } = await this.#helper(["update"], [kind === "vm" ? `${volume}:/copies` : `${volume}:/copies/${id}`], {
        input: JSON.stringify({ id, url, env: git, ...(certificates && { certificates }) }),
        network: "default",
        timeoutMs: CLONE_TIMEOUT_MS,
        signal,
      });
      const { bytes } = JSON.parse(stdout) as { bytes: number };
      this.#known.set(id, { id, bytes });
    });
  }

  /** Not one that a run has: the engine would refuse it, or the run's clones break. */
  async remove(id: string): Promise<void> {
    if (!REPOSITORY_ID.test(id)) return;
    const { engine, owner, kind } = this.#options;
    await this.#work(id, async () => {
      const use = this.#use(id);
      if (use.runs) return;
      use.removing = true;
      try {
        if (kind === "vm") await this.#helper(["remove", id], [`${this.#volume(id)}:/copies`]);
        else await removeVolume(engine, owner, this.#volume(id));
        this.#known.delete(id);
      } finally {
        use.removing = false;
      }
    });
  }

  /**
   * For one run. Rejects when the engine doesn't say what there is: a run
   * without a copy that its files need would take its clones for broken.
   */
  async use(ids: readonly string[]): Promise<CopiesInUse> {
    const wanted = [...new Set(ids)].filter((id) => REPOSITORY_ID.test(id));
    if (!wanted.length) return { ids: [], options: [], release: () => {} };
    const held = wanted.map((id) => this.#use(id));
    for (const use of held) use.runs++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      for (const use of held) use.runs--;
    };
    try {
      // An update goes on beside the run. A deletion that has begun doesn't.
      for (const use of held) if (use.removing) await use.work;
      // The engine would make a volume that is missing anew, without our labels.
      const there = await this.#volumes();
      const found = wanted.filter((id) => !there || there.has(id));
      return {
        ids: found,
        options: there ? found.flatMap((id) => ["--volume", `${this.#volume(id)}:${COPIES_DIR}/${id}:ro,nocopy`]) : [],
        release,
      };
    } catch (error) {
      release();
      throw new Error(`Couldn't look for the copies of the repositories: ${errorText(error)}`);
    }
  }
}

/** Those of containers, once no session's files of that kind are left on this engine. */
export async function deleteContainerCopies({ engine, owner, log }: HelperContext): Promise<void> {
  const start = copyVolumePrefix(owner);
  const names = (await listVolumes(engine, owner)).filter((name) => name.startsWith(start));
  for (const name of names) {
    const use = uses.get(`${name}/${name.slice(start.length)}`);
    if (use?.runs || use?.work) continue;
    await removeVolume(engine, owner, name, 1).catch((error) => log(`Couldn't delete ${name}: ${errorText(error)}`));
  }
}
