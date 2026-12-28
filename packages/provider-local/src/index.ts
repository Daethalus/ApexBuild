// The local provider: one Node process on this machine per run, each with a
// working directory and temp directory of its own under a sandbox root.
// Isolation is `none`: the runner and its agent run as this process's user, so
// the runner runs the agent guarded. On a machine that is itself a sandbox
// (`sandboxed`: a container or a VM that holds nothing else) it is `container`.
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { isElectron } from "@apex/agent/node";
import type { Sandbox, SandboxIsolation, SandboxProvider, SandboxSpec } from "@apex/provider";

import { allowlistedEnv, runnerEnv } from "./env.ts";
import { killTree, startProcess, type RunningProcess } from "./process.ts";
import { createSandboxDirs, createTempRoot, removeSandboxDir, sweepStaleDirs, type SandboxDirs } from "./sandbox-dir.ts";

export { allowlistedEnv, killTree };

export type LocalProviderOptions = {
  /**
   * The file each run starts, with `process.execPath`: the runner's
   * `src/index.ts` in a checkout, or its bundled `.js` in a packaged app.
   */
  runnerEntry: string;
  /** Where the runs' working directories live. Created if missing. */
  sandboxRoot: string;
  /** The worker id: its leftover directories are swept at startup. */
  owner: string;
  /**
   * Paths a guarded agent must not read, besides the home directory and
   * other runs' directories: where the server keeps its database and keys.
   */
  denyRead?: readonly string[];
  /**
   * What a runner may inherit from, through an allowlist (`./env.ts`): never
   * passed on as a whole.
   */
  env: Readonly<Record<string, string | undefined>>;
  /** Diagnostics, and every line the runners print. */
  log(...args: unknown[]): void;
  /**
   * This machine is a sandbox that holds nothing else: declare isolation
   * `container`, so agents run with full permissions. Default false.
   */
  sandboxed?: boolean;
  /** `process.execPath` is Electron's binary. Detected; tests set it. */
  electron?: boolean;
};

/**
 * Where other programs keep temporary files, which are the user's too. The
 * run's own folder in there stays open to it. Not on macOS: its own tools,
 * `git` among them, look for a cache in the user's temp folder, and whether
 * they do without is untried.
 */
const SHARED_TEMP = process.platform === "linux" ? [...new Set(["/tmp", tmpdir()])] : [];

class LocalProvider implements SandboxProvider {
  readonly name = "local";
  readonly isolation: SandboxIsolation;

  readonly #options: LocalProviderOptions;
  readonly #entry: string;
  readonly #sandboxRoot: string;
  #tempRoot = "";

  constructor(options: LocalProviderOptions) {
    this.#options = options;
    this.isolation = options.sandboxed ? "container" : "none";
    this.#entry = path.resolve(options.runnerEntry);
    this.#sandboxRoot = path.resolve(options.sandboxRoot);
  }

  /** Throw at startup, with a message whoever runs the server can act on. */
  async init() {
    if (!existsSync(this.#entry)) throw new Error(`No runner found at ${this.#entry}.`);
    await mkdir(this.#sandboxRoot, { recursive: true });

    // A live run lasts as long as it needs, so a directory can be in use for
    // a day (the sandbox backstop) or longer under an orphaned runner; the
    // sweep only takes what is older than that.
    const { log, owner } = this.#options;
    this.#tempRoot = await createTempRoot(this.#sandboxRoot);
    const removed = [
      ...(await sweepStaleDirs(path.join(this.#sandboxRoot, owner))),
      ...(await sweepStaleDirs(this.#tempRoot)),
    ];
    if (removed.length) {
      log(`Removed ${removed.length} stale sandbox director${removed.length === 1 ? "y" : "ies"}.`);
    }
    if (this.isolation !== "none") {
      log(
        "APEX_LOCAL_SANDBOXED is set: this machine counts as a sandbox, so agents run with " +
          "full permissions and can read anything the worker can, including its token."
      );
    }
  }

  async create(spec: SandboxSpec, signal: AbortSignal): Promise<Sandbox> {
    if (signal.aborted) throw new Error("The sandbox creation was aborted.");
    const { log } = this.#options;
    const dirs = await createSandboxDirs({
      root: this.#sandboxRoot,
      owner: spec.owner,
      runId: spec.runId,
      attempt: spec.attempt,
    });

    let runner: RunningProcess;
    try {
      runner = await startProcess({
        file: process.execPath,
        args: [this.#entry],
        cwd: dirs.work,
        env: runnerEnv({
          workerEnv: this.#options.env,
          tmpDir: dirs.tmp,
          workdir: dirs.work,
          denyRead: [this.#sandboxRoot, this.#tempRoot, ...SHARED_TEMP, ...(this.#options.denyRead ?? [])],
          specEnv: spec.env,
          electron: this.#options.electron ?? isElectron(),
        }),
        runToken: spec.runToken,
        timeoutMs: spec.timeoutMs,
        signal,
        tag: `[run ${spec.runId.slice(0, 12)}/${spec.attempt}]`,
        log,
        error: log,
      });
    } catch (err) {
      await this.#remove(dirs);
      throw err;
    }

    let destroyPromise: Promise<void> | null = null;
    const destroy = () => {
      destroyPromise ??= (async () => {
        await runner.stop();
        await this.#remove(dirs);
      })();
      return destroyPromise;
    };

    const onAbort = () => void destroy();
    signal.addEventListener("abort", onAbort, { once: true });
    void runner.exited.then(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) {
      await destroy();
      throw new Error("The sandbox creation was aborted.");
    }

    return {
      id: String(runner.pid ?? ""),
      runId: spec.runId,
      attempt: spec.attempt,
      exited: runner.exited,
      destroy,
      output: () => runner.output(),
    };
  }

  async #remove({ sandboxDir, tmp }: SandboxDirs) {
    for (const dir of [sandboxDir, tmp]) {
      if (!(await removeSandboxDir(dir))) {
        this.#options.log(`Couldn't remove ${dir}; a later startup's sweep will retry.`);
      }
    }
  }
}

/** Check the options, prepare the sandbox root and create the provider. */
export async function createLocalProvider(options: LocalProviderOptions): Promise<SandboxProvider> {
  const provider = new LocalProvider(options);
  await provider.init();
  return provider;
}
