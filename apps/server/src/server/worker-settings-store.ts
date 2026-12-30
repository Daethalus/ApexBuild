// The workers' settings (docs/runtimes.md §2): what a server admin chose in
// Server settings → Workers, and whether a worker may take runs by them.
import { isDeepStrictEqual } from "node:util";

import { eq, sql } from "drizzle-orm";

import {
  applyWorkerSettings,
  defaultWorkerSettings,
  type WorkerSettings,
  type WorkerStatus,
} from "@apex/protocol/worker-settings";

import { isLocalMode, mode } from "./config.ts";
import { db, type Tx } from "./db/index.ts";
import { externalWorkers, installation, workers, workerSettings } from "./db/schema.ts";
import { signal } from "./signals.ts";
import { BUILT_IN_WORKER, WorkerError } from "./worker-token.ts";

type Reader = Tx | ReturnType<typeof db>;

export type StoredSettings = {
  /** 0 until somebody changes them. */
  revision: number;
  /** The last revision that changed how runs are made (`worker_settings.runtime_revision`). */
  runtimeRevision: number;
  value: WorkerSettings;
};

/** The row as settings; null for a worker nobody has set up. */
export function toSettings(row: typeof workerSettings.$inferSelect | null | undefined): StoredSettings {
  const defaults = defaultWorkerSettings(mode());
  if (!row) return { revision: 0, runtimeRevision: 0, value: defaults };
  // The defaults fill in a setting that is newer than the row.
  const value = { ...defaults, ...row.value, sessionData: { ...defaults.sessionData, ...row.value.sessionData } };
  // Never on a server, whatever is stored.
  value.fullAccess &&= isLocalMode();
  return { revision: row.revision, runtimeRevision: row.runtimeRevision, value };
}

export async function loadWorkerSettings(q: Reader, workerId: string): Promise<StoredSettings> {
  const [row] = await q.select().from(workerSettings).where(eq(workerSettings.workerId, workerId));
  return toSettings(row);
}

/**
 * Whether agents that run directly on the user's own computer are unguarded
 * right now (architecture.md §10.1). Their browser is the only one that can
 * turn it on: see `PATCH /api/workers/:id/settings`.
 */
export async function hasFullAccess(q: Reader): Promise<boolean> {
  if (!isLocalMode()) return false;
  const { value } = await loadWorkerSettings(q, BUILT_IN_WORKER);
  return value.runtime === "local" && value.fullAccess;
}

/** What decides how a run is made: everything but what counts at once in the worker or here. */
function runtimeOf(settings: WorkerSettings) {
  const { enabled: _, slots: __, priority: ___, repositoryCopies: ____, sessionData: _____, fullAccess: ______, ...runtime } = settings;
  return runtime;
}

/**
 * Change a worker's settings. It gets them with its next heartbeat. Throws a
 * `WorkerError` that says, for a person, what can't be.
 */
export async function patchWorkerSettings(workerId: string, patch: unknown): Promise<void> {
  await db().transaction(async (tx) => {
    if (workerId !== BUILT_IN_WORKER) {
      const [worker] = await tx
        .select({ id: externalWorkers.id })
        .from(externalWorkers)
        .where(eq(externalWorkers.id, workerId));
      if (!worker) throw new WorkerError("Worker not found", 404);
    }
    const current = await loadWorkerSettings(tx, workerId);
    const value = applyWorkerSettings(current.value, patch);
    if (typeof value === "string") throw new WorkerError(value, 400);
    if (value.fullAccess && !isLocalMode()) {
      throw new WorkerError("Agents can have full access only in the desktop app.", 403);
    }
    // Saving what is there must not make the worker start over.
    if (isDeepStrictEqual(value, current.value)) return;
    const revision = current.revision + 1;
    const row = {
      revision,
      runtimeRevision: isDeepStrictEqual(runtimeOf(value), runtimeOf(current.value)) ? current.runtimeRevision : revision,
      value,
      updatedAt: new Date(),
    };
    await tx
      .insert(workerSettings)
      .values({ workerId, ...row })
      .onConflictDoUpdate({ target: workerSettings.workerId, set: row });
    // A worker that was turned on may have a claim waiting.
    await signal(tx, { topic: "dispatch", type: "workers" });
  });
}

/**
 * Whether a worker may take runs, and if not, why. One that never sent a status
 * (an older one) may. A status about settings that made runs another way
 * doesn't count: the worker would still make them that way.
 */
export type WorkerReadiness =
  | { state: "ready" }
  | { state: "off" }
  | { state: "preparing" | "problem"; message: string | null };

export function readinessOf(settings: StoredSettings, status: WorkerStatus | null): WorkerReadiness {
  if (!settings.value.enabled) return { state: "off" };
  if (!status) return { state: "ready" };
  if (status.revision < settings.runtimeRevision) return { state: "preparing", message: "It applies its new settings." };
  if (status.state === "ready") return { state: "ready" };
  return { state: status.state, message: status.message ?? null };
}

/** `readinessOf(…)` is `ready`, for a query on `workers`. */
export const workerIsReady = sql`not exists (
    select 1 from worker_settings ws where ws.worker_id = ${workers.id} and (
      ws.value ->> 'enabled' = 0 or ${workers.status} ->> 'revision' < ws.runtime_revision
    )
  ) and coalesce(${workers.status} ->> 'state', 'ready') = 'ready'`;

let known: { database: ReturnType<typeof db>; id: string } | null = null;

/** This installation's id, made with the database and never changed. */
export async function installId(): Promise<string> {
  const database = db();
  if (known?.database !== database) {
    const [row] = await database.select({ id: installation.installId }).from(installation);
    known = { database, id: row.id };
  }
  return known.id;
}
