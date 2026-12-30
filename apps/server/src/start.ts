// Starts and stops the server inside this process (docs/architecture.md §5.2).
// `index.ts` is the command around it; tests call it directly.
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { isIPv6 } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAdaptorServer } from "@hono/node-server";

import { createApp } from "./http/app.ts";
import { ensureAdminAccount, ensureLocalOwner } from "./server/auth-store.ts";
import {
  checkConfig,
  dataDirectory,
  isLocalMode,
  listenHost,
  listenPort,
  runnerEntry,
  webDirectory,
} from "./server/config.ts";
import { explainDataDirectoryError } from "./server/data-directory.ts";
import { stopComputerUsage } from "./server/computer-usage.ts";
import { closeDb, db } from "./server/db/index.ts";
import { lockDataDirectory } from "./server/instance-lock.ts";
import { builtinArticles } from "./server/knowledge/builtin.ts";
import { beginDrain, endDrain, serverCrashedReason, serverStoppedReason } from "./server/lifecycle.ts";
import { settleRuns, shiftLeasesForGap, startRunSweeper, stopRunSweeper } from "./server/runs.ts";
import { startRemoteAccess, stopRemoteAccess } from "./server/remote-access.ts";
import { ensureSecretsKey } from "./server/secrets.ts";
import { settleServerUpdate, startUpdates, stopUpdates } from "./server/updates.ts";
import { startWatchdog, stopWatchdog } from "./server/watchdog.ts";
import { workerToken } from "./server/worker-token.ts";
import { findRunner, type RunningWorker, startWorker } from "./worker.ts";

/** How long the worker gets to end its runs. */
const WORKER_STOP_MS = 15_000;
/** How long open requests get to finish. */
const REQUESTS_MS = 3_000;

export type RunningServer = {
  /** Where this computer reaches it, e.g. `http://127.0.0.1:3000`. */
  url: string;
  /** End the runs, close the connections and the database. Safe to call twice. */
  stop: () => Promise<void>;
};

let currentUrl: string | null = null;

/** The address of the running server on this computer; throws while there is none. */
export function serverUrl(): string {
  if (!currentUrl) throw new Error("The server isn't running.");
  return currentUrl;
}

/** The web app's files: `APEX_WEB_DIR`, else the ones built or shipped with the server. */
function findWebApp(): string | null {
  const configured = webDirectory();
  if (configured) return configured;
  const here = path.dirname(fileURLToPath(import.meta.url));
  // `web/` next to the bundle, or `apps/web/dist` from `apps/server/{src,dist}`.
  const candidates = [path.join(here, "web"), path.join(here, "../../web/dist")];
  return candidates.find((dir) => existsSync(path.join(dir, "index.html"))) ?? null;
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      reject(err.code === "EADDRINUSE" ? new Error(`Port ${port} on ${host} is already in use.`) : err);
    });
    server.listen(port, host, () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : port);
    });
  });
}

/** The address this computer reaches a server listening on `host` under. */
function localUrl(host: string, port: number): string {
  if (host === "0.0.0.0" || host === "::" || host === "") return `http://127.0.0.1:${port}`;
  return `http://${isIPv6(host) ? `[${host}]` : host}:${port}`;
}

const within = (work: Promise<unknown>, ms: number, what: string) => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.error(`[shutdown] ${what} took longer than ${ms / 1000} s; going on.`);
      resolve();
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
};

/**
 * How long an idle connection stays open. A request sent just as the server
 * closes its connection is lost (Node's 5 seconds make that likely on a busy
 * machine), so the client has to be the one that closes: this is longer than
 * reverse proxies keep theirs (nginx 60 seconds, Caddy 2 minutes), and `fetch`
 * goes by the `Keep-Alive` header.
 */
const KEEP_ALIVE_MS = 180_000;

export async function startServer(): Promise<RunningServer> {
  checkConfig();
  const directory = dataDirectory();
  let unlock: () => void;
  try {
    unlock = lockDataDirectory(directory);
  } catch (err) {
    throw explainDataDirectoryError(err, directory);
  }
  let http: Server | undefined;
  const answering = new Set<Promise<unknown>>();
  let worker: RunningWorker | null = null;
  let stopping: Promise<void> | undefined;
  let opened = false;

  const shutDown = async () => {
    // Event streams and long polls end first, so their requests are over.
    beginDrain();
    stopRunSweeper();
    stopWatchdog();
    stopUpdates();
    const usageStopped = stopComputerUsage();
    if (worker) {
      await within(worker.stop(), WORKER_STOP_MS, "Stopping the worker").catch((err) =>
        console.error("[shutdown] Stopping the worker failed:", err)
      );
    }
    const devicesGone = stopRemoteAccess(REQUESTS_MS);
    if (http?.listening) {
      const closed = new Promise<void>((resolve) => http!.close(() => resolve()));
      http.closeIdleConnections();
      const force = setTimeout(() => http!.closeAllConnections(), REQUESTS_MS);
      await closed;
      clearTimeout(force);
      await devicesGone;
      // A request whose client is gone may still be writing.
      await within(Promise.allSettled(answering), REQUESTS_MS, "Finishing the last requests");
    }
    await within(usageStopped, REQUESTS_MS, "Stopping the reads of model limits");
    // Not after a database that couldn't be opened: this would try it again.
    if (opened) {
      await settleRuns(serverStoppedReason()).catch((err) =>
        console.error("[shutdown] Ending the runs failed:", err)
      );
    }
    await closeDb();
    unlock();
    currentUrl = null;
  };

  try {
    endDrain();
    ensureSecretsKey();
    // Opens the database, creating a new one: a problem with it stops the start.
    db();
    opened = true;
    builtinArticles();
    if (isLocalMode()) await ensureLocalOwner();
    if ((await ensureAdminAccount()) === "created") {
      console.log(`Created the admin account ${process.env.APEX_ADMIN_EMAIL?.trim()}.`);
    }
    const { failed, requeued } = await settleRuns(serverCrashedReason());
    if (failed || requeued) {
      console.log(`[runs] The last stop cut off ${failed} run(s); ${requeued} went back in the queue.`);
    }

    // The runs on external workers went on meanwhile: give them the time back
    // before the first of them reconnects.
    await shiftLeasesForGap();

    let port = listenPort();
    const app = createApp({ port: () => port, webDirectory: findWebApp() });
    // `app` reads bodies the routes leave; the adapter would cut the connection.
    const answer = async (request: Request, env: object) => {
      const response = Promise.resolve(app.fetch(request, env));
      answering.add(response);
      try {
        return await response;
      } finally {
        answering.delete(response);
      }
    };
    const createServer = (remote: boolean) => {
      const server = createAdaptorServer({
        fetch: (request: Request, env: object) => answer(request, { ...env, remote }),
        autoCleanupIncoming: false,
      }) as Server;
      server.keepAliveTimeout = KEEP_ALIVE_MS;
      return server;
    };
    http = createServer(false);
    port = await listen(http, port, listenHost());
    currentUrl = localUrl(listenHost(), port);
    if (isLocalMode()) await startRemoteAccess({ createServer: () => createServer(true), port: () => port });
    startRunSweeper();
    startWatchdog();
    // The server is of use without knowing how its update went.
    await settleServerUpdate().catch((err) => console.error("[updates] Looking at the last update failed:", err));
    startUpdates();
    // Turning it off is one of its settings (docs/runtimes.md §2).
    const runner = runnerEntry() ?? findRunner();
    if (!runner || !existsSync(runner)) {
      // The server is of use without it: external workers have their own.
      const where = runner ? ` at ${runner}` : "";
      console.error(`[worker] No runner found${where}, so this server runs no agents itself. Set APEX_RUNNER_ENTRY.`);
    } else {
      worker = await startWorker({
        url: currentUrl,
        token: workerToken(),
        dataDirectory: directory,
        runnerEntry: runner,
      });
    }
    return { url: currentUrl, stop: () => (stopping ??= shutDown()) };
  } catch (err) {
    const reason = explainDataDirectoryError(err, directory);
    await shutDown().catch(() => {});
    throw reason;
  }
}
