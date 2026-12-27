// The built-in worker: `@apex/worker` in this process. It reaches the server
// only over HTTP, like an external worker (`worker-command.ts`). `start.ts` starts it once
// the server listens and stops it before the runs are settled.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { type RunningWorker, startWorker as start } from "@apex/worker";

import { BUILT_IN_WORKER } from "./server/worker-token.ts";

export type { RunningWorker };

export type WorkerOptions = {
  /** Where the worker and its runners reach the server: always this computer. */
  url: string;
  /** The bearer token for `/api/worker/*`, new at each start. */
  token: string;
  /** Runs at once; at least 1. */
  slots: number;
  /** The server's data directory: sandboxes go in it, and agents can't read the rest. */
  dataDirectory: string;
  runnerEntry: string;
};

/** The runner shipped next to the bundled server, or the one of this checkout. Null when there is neither. */
export function findRunner(): string | null {
  const shipped = path.join(path.dirname(fileURLToPath(import.meta.url)), "../runner/index.js");
  if (existsSync(shipped)) return shipped;
  try {
    const entry = fileURLToPath(import.meta.resolve("@apex/runner"));
    return existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

export function startWorker(options: WorkerOptions): Promise<RunningWorker> {
  return start({
    backendUrl: options.url,
    token: options.token,
    owner: BUILT_IN_WORKER,
    slots: options.slots,
    sandboxRoot: path.join(options.dataDirectory, "sandboxes"),
    runnerEntry: options.runnerEntry,
    denyRead: [options.dataDirectory],
    log: (...args) => console.log("[worker]", ...args),
    onFatal: (err) => console.error("[worker] The built-in worker stopped and takes no runs until the server restarts:", err),
  });
}
