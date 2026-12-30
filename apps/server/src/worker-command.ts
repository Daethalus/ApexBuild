// The `apexbuild worker` command: an external worker (docs/architecture.md
// §5.6). It claims runs from a server elsewhere, over HTTP only: it opens no
// database and needs no data directory.
import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";

import {
  type RunningWorker,
  startWorker,
  WorkerAuthError,
  WorkerTakenOverError,
} from "@apex/worker";

import { apexImage, currentBuild, externalWorkerConfig, runnerEntry } from "./server/config.ts";
import { findRunner, release } from "./worker.ts";

/**
 * How long the current runs get to end after SIGTERM. The container's stop
 * timeout has to be longer.
 */
const DRAIN_MS = 25_000;

/** A folder of this user's own for the runs' working directories. */
function sandboxRoot(): string {
  const user = process.getuid?.() ?? userInfo().username;
  const root = path.join(tmpdir(), `apexbuild-worker-${user}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // Its name is predictable: refuse one that somebody else made first.
  const info = lstatSync(root);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error(`${root} exists and isn't this user's folder. Delete it, or set TMPDIR.`);
  }
  return root;
}

/** Why the worker stopped for good, for whoever runs it. */
function explain(err: Error, serverUrl: string): string {
  if (err instanceof WorkerAuthError) {
    return `${serverUrl} refused APEX_WORKER_TOKEN: ${err.message}`;
  }
  if (err instanceof WorkerTakenOverError) {
    return `${err.message} Give every worker a token of its own.`;
  }
  return err.message;
}

/** Runs until it is stopped or the server refuses it; then exits the process. */
export async function runWorker(): Promise<void> {
  const { serverUrl, token } = externalWorkerConfig();
  const entry = runnerEntry() ?? findRunner();
  if (!entry) throw new Error("No runner found. Set APEX_RUNNER_ENTRY.");

  const log = (...args: unknown[]) => console.log("[worker]", ...args);
  let worker: RunningWorker | null = null;
  let stopping = false;

  const stop = async () => {
    if (stopping) {
      // Asked twice: don't wait for the runs any longer.
      log("Stopping now.");
      await worker?.stop();
      return;
    }
    stopping = true;
    await worker?.drain(DRAIN_MS);
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());

  log(`Taking runs from ${serverUrl}.`);
  const build = currentBuild();
  worker = await startWorker({
    ...(build && { build: build.id }),
    backendUrl: serverUrl,
    token,
    sandboxRoot: sandboxRoot(),
    runnerEntry: entry,
    apexImage: apexImage(),
    release: release(),
    log,
    onFatal: (err) => {
      console.error(`The worker stopped: ${explain(err, serverUrl)}`);
      // Another process has the worker now, so this one isn't needed: 0 keeps
      // a restart policy for failures from taking it back.
      const code = err instanceof WorkerTakenOverError ? 0 : 1;
      void worker!.stop().then(() => process.exit(code));
    },
  });
  // A signal that came before the worker existed.
  if (stopping) {
    await worker.stop();
    process.exit(0);
  }
}
