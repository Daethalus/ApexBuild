// The workers of this server, for Server settings → Workers: list them, add an
// external one and remove it (docs/architecture.md §5.6).
import { eq, sql } from "drizzle-orm";

import {
  type CreateWorkerResponse,
  type RemoveWorkerResponse,
  WORKER_NAME,
  type WorkerInfo,
  type WorkersResponse,
} from "@apex/protocol/workers";

import { publicUrl, workerSlots } from "./config.ts";
import { db, isUniqueViolation } from "./db/index.ts";
import { externalWorkers, type WorkerRow, workers } from "./db/schema.ts";
import { settleWorkerInTx } from "./runs.ts";
import { signal } from "./signals.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";
import { BUILT_IN_WORKER, hashWorkerToken, newWorkerToken, WorkerError } from "./worker-token.ts";

const toInfo = (id: string, row: WorkerRow | null): WorkerInfo => {
  const online = !!row && Date.now() - row.lastSeenAt.getTime() < WORKER_LEASE_MS;
  return {
    id,
    builtIn: id === BUILT_IN_WORKER,
    online,
    slots: row?.slots ?? null,
    active: online ? row.active : 0,
    lastSeenAt: row?.lastSeenAt.toISOString() ?? null,
  };
};

export async function listWorkers(): Promise<WorkersResponse> {
  const [[builtIn], external] = await Promise.all([
    db().select().from(workers).where(eq(workers.id, BUILT_IN_WORKER)),
    db()
      .select({ id: externalWorkers.id, row: workers })
      .from(externalWorkers)
      .leftJoin(workers, eq(workers.id, externalWorkers.id))
      .orderBy(sql`lower(${externalWorkers.id})`),
  ]);
  const slots = workerSlots();
  return {
    workers: [
      // `APEX_WORKER_SLOTS=0`: this server has no worker of its own.
      ...(slots > 0 ? [{ ...toInfo(BUILT_IN_WORKER, builtIn ?? null), slots }] : []),
      ...external.map(({ id, row }) => toInfo(id, row)),
    ],
    serverUrl: publicUrl(),
  };
}

/** Add an external worker. Its token is in the result and nowhere else. */
export async function createWorker(name: unknown): Promise<CreateWorkerResponse> {
  const id = typeof name === "string" ? name.trim() : "";
  if (!WORKER_NAME.test(id)) {
    throw new WorkerError(
      "A worker's name has 1 to 64 letters, digits, dots, dashes or underscores, and starts with a letter or digit.",
      400
    );
  }
  const taken = () => new WorkerError(`There is already a worker named "${id}".`, 409);
  if (id.toLowerCase() === BUILT_IN_WORKER) throw taken();
  const token = newWorkerToken();
  try {
    await db().transaction(async (tx) => {
      const [same] = await tx
        .select({ id: externalWorkers.id })
        .from(externalWorkers)
        .where(sql`lower(${externalWorkers.id}) = ${id.toLowerCase()}`);
      if (same) throw taken();
      await tx.insert(externalWorkers).values({ id, tokenHash: hashWorkerToken(token) });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw taken();
    throw err;
  }
  return { worker: toInfo(id, null), token };
}

/**
 * Remove an external worker: from this commit on its token is refused, and its
 * runs are settled as lost. The process hears so on its next request and ends
 * what it still runs; the runners hear that their runs are over.
 */
export async function removeWorker(id: string): Promise<RemoveWorkerResponse> {
  if (id === BUILT_IN_WORKER) throw new WorkerError("The built-in worker can't be removed.", 400);
  return db().transaction(async (tx) => {
    const removed = await tx.delete(externalWorkers).where(eq(externalWorkers.id, id)).returning();
    if (!removed.length) throw new WorkerError("Worker not found", 404);
    const settled = await settleWorkerInTx(tx, id, {
      failed: `The worker "${id}" was removed while this run was working.`,
      requeued: "The worker was removed before the run started.",
      check: "The worker was removed during the check.",
      kind: "worker_removed",
    });
    // Ends the claim it may be waiting in.
    await signal(tx, { topic: "dispatch", type: "queued" });
    return settled;
  });
}
