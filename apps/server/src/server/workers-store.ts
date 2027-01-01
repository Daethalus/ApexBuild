// The workers of this server, for Server settings → Workers and the overview:
// list them, add an external one, change its settings, give it to an
// organization and remove it (docs/architecture.md §5.6, §5.7).
import { and, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";

import {
  type CreateWorkerResponse,
  type RemoveWorkerResponse,
  WORKER_NAME,
  type WorkerInfo,
  type WorkerOrganization,
  type WorkersResponse,
  type WorkspaceWorker,
} from "@apex/protocol/workers";

import { isLocalMode, publicUrl } from "./config.ts";
import { db, isUniqueViolation, type Tx } from "./db/index.ts";
import { externalWorkers, organizations, runs, subagents, type WorkerRow, workers, workerSettings, workspaces } from "./db/schema.ts";
import { listServerOrganizations } from "./organizations-store.ts";
import { finishRun, lockRun, settleWorkerInTx } from "./runs.ts";
import { signal } from "./signals.ts";
import { forgetWorkerImages } from "./worker-images.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";
import { joinedWorker, servesUser } from "./worker-organizations.ts";
import { loadWorkerSettings, patchWorkerSettings, type StoredSettings, toSettings } from "./worker-settings-store.ts";
import { BUILT_IN_WORKER, hashWorkerToken, newWorkerToken, WorkerError } from "./worker-token.ts";

const toInfo = (
  id: string,
  organization: WorkerOrganization | null,
  row: WorkerRow | null,
  settings: StoredSettings
): WorkerInfo => {
  const online = !!row && Date.now() - row.lastSeenAt.getTime() < WORKER_LEASE_MS;
  return {
    id,
    organization,
    builtIn: id === BUILT_IN_WORKER,
    online,
    slots: row?.slots ?? null,
    active: online ? row.active : 0,
    lastSeenAt: row?.lastSeenAt.toISOString() ?? null,
    settings: settings.value,
    revision: settings.revision,
    capabilities: row?.capabilities ?? null,
    status: row?.status ?? null,
    load: (online && row.load) || null,
    ...((!row || row.sessionData) && { sessionData: row?.sessionData?.sessions || row?.sessionData?.copies ? row.sessionData : null }),
    version: row?.version ?? null,
    update: row?.update ?? null,
  };
};

const organizationColumns = { id: organizations.id, name: organizations.name };

/** The organization a worker is given to; null for a public worker. */
async function findOrganization(tx: Tx, id: string | null): Promise<WorkerOrganization | null> {
  if (id === null) return null;
  const [organization] = await tx.select(organizationColumns).from(organizations).where(eq(organizations.id, id));
  if (!organization) throw new WorkerError("Organization not found", 404);
  return organization;
}

/** One worker as the page shows it, by its id. */
async function workerInfo(id: string): Promise<WorkerInfo> {
  const found = (await workerInfos()).find((worker) => worker.id === id);
  if (!found) throw new WorkerError("Worker not found", 404);
  return found;
}

/** `PATCH /api/workers/:id/settings`. */
export async function changeWorkerSettings(id: string, patch: unknown): Promise<WorkerInfo> {
  await patchWorkerSettings(id, patch);
  return workerInfo(id);
}

export async function listWorkers(): Promise<WorkersResponse> {
  const [workers, organizations] = await Promise.all([
    workerInfos(),
    // `local` mode shows no sign of its one organization (§5.7).
    isLocalMode() ? [] : listServerOrganizations(),
  ]);
  return { workers, organizations, serverUrl: publicUrl() };
}

/** The workers there for the user: public ones and their organizations'. */
export const listWorkersFor = (userId: string): Promise<WorkerInfo[]> =>
  workerInfos(servesUser(joinedWorker, userId));

/** The workers there for a workspace, which it can choose from: public ones and its organization's. */
export async function listWorkspaceWorkers(workspaceId: string): Promise<WorkspaceWorker[]> {
  const organization = db()
    .select({ id: workspaces.organizationId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const all = await workerInfos(
    or(isNull(externalWorkers.organizationId), inArray(externalWorkers.organizationId, organization))
  );
  return all.map(({ id, builtIn, online, settings }) => ({ id, builtIn, online, enabled: settings.enabled }));
}

/** The built-in worker, then the external ones that `which` picks, by name. */
export async function workerInfos(which?: SQL): Promise<WorkerInfo[]> {
  const [[builtIn], builtInSettings, external] = await Promise.all([
    db().select().from(workers).where(eq(workers.id, BUILT_IN_WORKER)),
    loadWorkerSettings(db(), BUILT_IN_WORKER),
    db()
      .select({ id: externalWorkers.id, organization: organizationColumns, row: workers, settings: workerSettings })
      .from(externalWorkers)
      .leftJoin(organizations, eq(organizations.id, externalWorkers.organizationId))
      .leftJoin(workers, eq(workers.id, externalWorkers.id))
      .leftJoin(workerSettings, eq(workerSettings.workerId, externalWorkers.id))
      // `local` mode refuses them (`worker-token.ts`), also when the data
      // directory was a server's before.
      .where(and(isLocalMode() ? sql`false` : undefined, which))
      .orderBy(sql`lower(${externalWorkers.id})`),
  ]);
  return [
    toInfo(BUILT_IN_WORKER, null, builtIn ?? null, builtInSettings),
    ...external.map(({ id, organization, row, settings }) => toInfo(id, organization, row, toSettings(settings))),
  ];
}

/**
 * Add an external worker, for one organization or (null) for everybody. Its
 * token is in the result and nowhere else.
 */
export async function createWorker(name: unknown, organizationId: string | null = null): Promise<CreateWorkerResponse> {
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
  let organization: WorkerOrganization | null;
  try {
    organization = await db().transaction(async (tx) => {
      const owner = await findOrganization(tx, organizationId);
      const [same] = await tx
        .select({ id: externalWorkers.id })
        .from(externalWorkers)
        .where(sql`lower(${externalWorkers.id}) = ${id.toLowerCase()}`);
      if (same) throw taken();
      await tx.insert(externalWorkers).values({ id, tokenHash: hashWorkerToken(token), organizationId });
      return owner;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw taken();
    throw err;
  }
  return { worker: toInfo(id, organization, null, toSettings(null)), token };
}

/**
 * Give an external worker to an organization, or make it public again (null).
 * What it holds goes on; every waiting claim looks again, by the new rule.
 */
export async function setWorkerOrganization(id: string, organizationId: string | null): Promise<WorkerInfo> {
  if (id === BUILT_IN_WORKER) {
    throw new WorkerError(
      "The built-in worker takes every organization's work. Turn it off in its settings if it shouldn't.",
      400
    );
  }
  return db().transaction(async (tx) => {
    const organization = await findOrganization(tx, organizationId);
    const changed = await tx.update(externalWorkers).set({ organizationId }).where(eq(externalWorkers.id, id)).returning();
    if (!changed.length) throw new WorkerError("Worker not found", 404);
    const [row] = await tx.select().from(workers).where(eq(workers.id, id));
    await signal(tx, { topic: "dispatch", type: "workers" });
    return toInfo(id, organization, row ?? null, await loadWorkerSettings(tx, id));
  });
}

/**
 * Remove an external worker: from this commit on its token is refused, and its
 * runs are settled as lost, also those that only wait for it. The process hears so on its next request and ends
 * what it still runs; the runners hear that their runs are over.
 */
export async function removeWorker(id: string): Promise<RemoveWorkerResponse> {
  if (id === BUILT_IN_WORKER) throw new WorkerError("The built-in worker can't be removed.", 400);
  return db().transaction(async (tx) => {
    const removed = await tx.delete(externalWorkers).where(eq(externalWorkers.id, id)).returning();
    if (!removed.length) throw new WorkerError("Worker not found", 404);
    const unstarted = await failRunsPlacedOn(tx, id);
    const settled = await settleWorkerInTx(tx, id, {
      failed: `The worker "${id}" was removed while this run was working.`,
      requeued: "The worker was removed before the run started.",
      check: "The worker was removed during the check.",
      kind: "worker_removed",
    });
    await tx.delete(workerSettings).where(eq(workerSettings.workerId, id));
    await forgetWorkerImages(tx, id);
    // A worker added with this name later may be another machine: what these runs
    // left clean says nothing about the files there.
    await tx.update(runs).set({ engine: null }).where(eq(runs.workerId, id));
    // Ends the claim it may be waiting in.
    await signal(tx, { topic: "dispatch", type: "queued" });
    return { ...settled, failed: settled.failed + unstarted };
  });
}

/**
 * End the runs that wait for this worker alone, because a manager chose it for
 * a subagent. They would wait forever; so their managers are woken, and can
 * choose another. Returns how many failed.
 */
async function failRunsPlacedOn(tx: Tx, id: string): Promise<number> {
  const waiting = await tx
    .select({ id: runs.id })
    .from(subagents)
    .innerJoin(runs, eq(runs.id, subagents.runId))
    .where(and(eq(subagents.worker, id), eq(runs.status, "queued"), eq(runs.attached, false), eq(runs.cancelRequested, false)));
  for (const { id: runId } of waiting) {
    const run = await lockRun(tx, runId);
    if (!run) continue;
    await finishRun(tx, run, "failed", `The worker "${id}", which was chosen for this subagent, was removed before it started.`, {
      kind: "worker_removed",
    });
  }
  return waiting.length;
}
