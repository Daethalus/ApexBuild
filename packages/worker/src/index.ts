// The worker, as a library: it claims queued runs from the server and starts
// a runner process for each on this machine. The server runs one in its own
// process, and `apexbuild worker` runs one elsewhere; both talk to the server
// only through `/api/worker/*`.
import { randomUUID } from "node:crypto";

import { createLocalProvider } from "@apex/provider-local";

import { Backend } from "./backend.ts";
import { SandboxWorker } from "./worker.ts";

export { WorkerAuthError, WorkerForbiddenError, WorkerProtocolError, WorkerTakenOverError } from "./backend.ts";

export type StartWorkerOptions = {
  /** Where the worker and its runners reach the server, e.g. `http://127.0.0.1:3000`. */
  backendUrl: string;
  /** The bearer token of `/api/worker/*`. It also tells the server which worker this is. */
  token: string;
  /** The folder in `sandboxRoot` for this worker's runs: `^[A-Za-z0-9._-]{1,64}$`. */
  owner: string;
  /** Runs at once, 1–32. */
  slots: number;
  /** Where each run gets its working directory. Created if missing. */
  sandboxRoot: string;
  /**
   * The file that is started for each run: `@apex/runner`'s `src/index.ts`,
   * or its bundled `.js` in a packaged app.
   */
  runnerEntry: string;
  /** What agents must not read besides the home directory, e.g. the server's data directory. */
  denyRead?: readonly string[];
  /**
   * This machine is a sandbox that holds nothing else, so agents run with full
   * permissions. Never for the server's own worker. Default false.
   */
  sandboxed?: boolean;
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
 * listening afterwards.
 */
export async function startWorker(options: StartWorkerOptions): Promise<RunningWorker> {
  const { backendUrl, token, owner, slots, log } = options;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(owner) || owner === "." || owner === "..") {
    throw new Error("owner must match ^[A-Za-z0-9._-]{1,64}$.");
  }
  if (!Number.isSafeInteger(slots) || slots < 1 || slots > 32) {
    throw new Error("slots must be an integer from 1 to 32.");
  }
  const provider = await createLocalProvider({
    runnerEntry: options.runnerEntry,
    sandboxRoot: options.sandboxRoot,
    owner,
    ...(options.sandboxed && { sandboxed: true }),
    ...(options.denyRead && { denyRead: options.denyRead }),
    env: options.env ?? process.env,
    log,
  });
  const worker = new SandboxWorker({
    owner,
    instanceId: randomUUID(),
    slots,
    backendUrl,
    backend: new Backend(backendUrl, token, { log }),
    provider,
    log,
    ...(options.onFatal && { onFatal: options.onFatal }),
  });
  worker.start();
  return { drain: (ms) => worker.drain(ms), stop: () => worker.stop() };
}
