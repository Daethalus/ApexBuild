// The worker, as a library: it claims queued runs from the server and starts
// a runner for each on this machine. The server runs one in its own
// process, and `apexbuild worker` runs one elsewhere; both talk to the server
// only through `/api/worker/*`.
//
// What it runs agents in, and how many at once, are settings the server sends
// with its heartbeats' answers (docs/runtimes.md §2).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import { Backend } from "./backend.ts";
import { localGpuLoad } from "./local-gpu.ts";
import { realProviders, realSelfUpdate } from "./providers.ts";
import { SandboxWorker } from "./worker.ts";

export { replaceWorkerContainer } from "./providers.ts";
export { WorkerAuthError, WorkerForbiddenError, WorkerProtocolError, WorkerTakenOverError } from "./backend.ts";

export type StartWorkerOptions = {
  /** Where the worker and its runners reach the server, e.g. `http://127.0.0.1:3000`. */
  backendUrl: string;
  /** The bearer token of `/api/worker/*`. It also tells the server which worker this is. */
  token: string;
  /** Where a run without a container gets its working directory, and images their clones. Created if missing. */
  sandboxRoot: string;
  /**
   * The file that is started for a run without a container: `@apex/runner`'s
   * `src/index.ts`, or its bundled `.js` in a packaged app.
   */
  runnerEntry: string;
  /** What agents must not read besides the home directory, e.g. the server's data directory. */
  denyRead?: readonly string[];
  /** ApexBuild's own image, for a machine that can't get the public one (`APEX_IMAGE`). Null: found by itself. */
  apexImage: string | null;
  /** The version of a released build, whose image is used. Null in a checkout. */
  release: string | null;
  /**
   * The published build this process is, when it is a worker of its own: the server
   * may then update it (docs/architecture.md §5.10). Absent for the server's.
   */
  build?: string;
  /** Diagnostics, including every line the runners print. */
  log(...args: unknown[]): void;
  /**
   * What runners may inherit from, through an allowlist: `PATH`, proxy
   * settings, model credentials. Default: `process.env`.
   */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * The server refused the worker for good (a wrong token, another process
   * with its token). It has stopped; a new `startWorker` is needed.
   */
  onFatal?(err: Error): void;
};

export type RunningWorker = {
  /**
   * Take no new runs, give the current ones up to `ms` to end, then `stop`.
   * A process that takes the worker over meanwhile doesn't end them.
   */
  drain(ms: number): Promise<void>;
  /**
   * End every run and resolve. Call it while the server still answers, so the
   * runs are reported as ended; without an answer it gives up after 5 s.
   */
  stop(): Promise<void>;
};

/**
 * Start a worker. Rejects when the options can't work (no runner at
 * `runnerEntry`). Resolves without waiting for the server, which may start
 * listening afterwards. What the settings then ask for may still not work
 * here; the server hears why.
 */
export async function startWorker(options: StartWorkerOptions): Promise<RunningWorker> {
  const { backendUrl, token, log } = options;
  const runnerEntry = path.resolve(options.runnerEntry);
  if (!existsSync(runnerEntry)) throw new Error(`No runner found at ${runnerEntry}.`);
  const env = options.env ?? process.env;
  const worker = new SandboxWorker({
    ...realProviders({ ...options, runnerEntry, env }),
    ...(options.build && { selfUpdate: realSelfUpdate(options.build, env) }),
    gpuLoad: localGpuLoad({ env, log }),
    instanceId: randomUUID(),
    backendUrl,
    backend: new Backend(backendUrl, token, { log }),
    // No worker can be named like this, so it is never a folder of runs.
    imageFolder: path.join(options.sandboxRoot, ".images"),
    log,
    ...(options.onFatal && { onFatal: options.onFatal }),
  });
  worker.start();
  return { drain: (ms) => worker.drain(ms), stop: () => worker.stop() };
}
