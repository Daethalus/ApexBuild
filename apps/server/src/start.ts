// Starts and stops the server inside this process (docs/architecture.md §5.2).
// `main.ts` is the command around it; tests call it directly.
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
  webDirectory,
  workerSlots,
} from "./server/config.ts";
import { closeDb, db } from "./server/db/index.ts";
import { lockDataDirectory } from "./server/instance-lock.ts";
import { builtinArticles } from "./server/knowledge/builtin.ts";
import { beginDrain, endDrain } from "./server/lifecycle.ts";
import { settleRuns, startRunSweeper, stopRunSweeper } from "./server/runs.ts";
import { ensureSecretsKey } from "./server/secrets.ts";
import { startWatchdog, stopWatchdog } from "./server/watchdog.ts";
import { workerToken } from "./server/worker-token.ts";
import { type RunningWorker, startWorker } from "./worker.ts";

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

export async function startServer(): Promise<RunningServer> {
  checkConfig();
  const directory = dataDirectory();
  const unlock = lockDataDirectory(directory);
  let http: Server | undefined;
  let worker: RunningWorker | null = null;
  let stopping: Promise<void> | undefined;

  const shutDown = async () => {
    // Event streams and long polls end first, so their requests are over.
    beginDrain();
    stopRunSweeper();
    stopWatchdog();
    if (worker) {
      await within(worker.stop(), WORKER_STOP_MS, "Stopping the worker").catch((err) =>
        console.error("[shutdown] Stopping the worker failed:", err)
      );
    }
    if (http?.listening) {
      const closed = new Promise<void>((resolve) => http!.close(() => resolve()));
      http.closeIdleConnections();
      const force = setTimeout(() => http!.closeAllConnections(), REQUESTS_MS);
      await closed;
      clearTimeout(force);
    }
    await settleRuns("The server was stopped while this run was working.").catch((err) =>
      console.error("[shutdown] Ending the runs failed:", err)
    );
    await closeDb();
    unlock();
    currentUrl = null;
  };

  try {
    endDrain();
    ensureSecretsKey();
    // Opens and migrates the database: a problem with it stops the start.
    db();
    builtinArticles();
    if (isLocalMode()) await ensureLocalOwner();
    if ((await ensureAdminAccount()) === "created") {
      console.log(`Created the admin account ${process.env.APEX_ADMIN_EMAIL?.trim()}.`);
    }
    const { failed, requeued } = await settleRuns("The server stopped while this run was working.");
    if (failed || requeued) {
      console.log(`[runs] The last stop cut off ${failed} run(s); ${requeued} went back in the queue.`);
    }

    let port = listenPort();
    const app = createApp({ port: () => port, webDirectory: findWebApp() });
    // `app` reads bodies the routes leave; the adapter would cut the connection.
    http = createAdaptorServer({ fetch: app.fetch, autoCleanupIncoming: false }) as Server;
    port = await listen(http, port, listenHost());
    currentUrl = localUrl(listenHost(), port);
    startRunSweeper();
    startWatchdog();
    const slots = workerSlots();
    if (slots > 0) {
      worker = await startWorker({
        url: currentUrl,
        token: workerToken(),
        slots,
        sandboxDirectory: path.join(directory, "sandboxes"),
      });
    }
    return { url: currentUrl, stop: () => (stopping ??= shutDown()) };
  } catch (err) {
    await shutDown().catch(() => {});
    throw err;
  }
}
