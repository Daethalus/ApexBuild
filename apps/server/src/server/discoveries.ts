// Model checks (`ModelDiscovery`): a short sandbox whose runner only reports
// the models its runtimes offer, then exits. Runners report models while they
// run, so without checks the catalog stays at the built-in list until the
// first run, and stops following the sandboxes' environment once runs stop.
//
// A check runs with one user's model secrets, the
// ones that user's runs get. It is queued when the catalog was never reported
// (or its last report is old, or a worker started since, or the models at one of
// the user's endpoints aren't read) and someone opens a page with model lists or
// with the secrets, when a user's model secrets change, and when someone asks
// for one. Workers claim checks like runs, after the runs, and the dispatch rules are the same: a token per
// claim, a lease per phase, requeues, and heartbeat cleanup. Only
// `dispatch.ts` and the runner API branch on `isDiscoveryId`; the worker and
// the providers can't tell a check from a run.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { and, asc, desc, eq, inArray, isNull, lt, not, notInArray, sql } from "drizzle-orm";

import type { ClaimedRun, SandboxExit, SandboxReport } from "@apex/protocol/dispatch";
import type { ModelDiscovery } from "@apex/protocol/agents";
import type { DiscoveryAssignment, RuntimeModelsReport } from "@apex/protocol/runner";

import { ago, db, type Tx } from "./db/index.ts";
import { ACTIVE_RUN_STATUSES, externalWorkers, type ModelDiscoveryRow, modelDiscoveries, workers } from "./db/schema.ts";
import {
  CLAIM_ACK_MS,
  MAX_DISPATCH_ATTEMPTS,
  PROVISION_LEASE_MS,
  provisionLeaseFor,
  QUEUE_TIMEOUT_MS,
  stillCreating,
  WORKER_LEASE_MS,
} from "./dispatch.ts";
import {
  assignedEndpoints,
  hasUnreadEndpoint,
  loadUserModelSecrets,
  modelSecretValues,
  saveEndpointReports,
  saveEndpointsNotRead,
} from "./model-secrets-store.ts";
import { isActive, leaseFor, type RunnerAccess } from "./runs.ts";
import { catalogNeedsDiscovery, saveRuntimeModels } from "./runtimes.ts";
import { signal } from "./signals.ts";
import { workerIsReady } from "./worker-settings-store.ts";
import { joinedWorker, servesCheck, servesOwner, type ServingWorker } from "./worker-organizations.ts";

// No imports are used at module level: `dispatch.ts` imports this module.
const envMs = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const PREFIX = "discovery-";

/** From the runner fetching its assignment to its report. Discovery takes seconds. */
const CHECK_LEASE_MS = envMs("APEX_DISCOVERY_LEASE_MS", 2 * 60_000);
/** Hard wall-clock limit for a check's sandbox. */
const SANDBOX_TIMEOUT_MS = envMs("APEX_DISCOVERY_SANDBOX_TIMEOUT_MS", 3 * 60_000);
/** An automatic check runs when the newest report of a runtime is older than this. */
const MAX_REPORT_AGE_MS = envMs("APEX_DISCOVERY_MAX_AGE_MS", 24 * 60 * 60_000);
/**
 * An automatic check is not repeated for a user sooner than this, so a check
 * that keeps failing (no credentials, a broken sandbox) can't loop.
 */
const AUTO_RETRY_MS = envMs("APEX_DISCOVERY_RETRY_MS", 10 * 60_000);
/** Finished checks are pruned after this. */
const RETENTION_MS = 7 * 24 * 60 * 60_000;

/** A model check's id, as opposed to a run's. */
export const isDiscoveryId = (id: string) => id.startsWith(PREFIX);

const hashToken = (token: string) => createHash("sha256").update(token).digest();

const toDiscovery = (row: ModelDiscoveryRow): ModelDiscovery => ({
  id: row.id,
  // Checks are never cancelled; a stray value reads as a failure.
  status:
    row.status === "queued" || row.status === "running" || row.status === "completed"
      ? row.status
      : "failed",
  trigger: row.trigger === "manual" || row.trigger === "secrets" ? row.trigger : "auto",
  ...(row.error && { error: row.error }),
  createdAt: row.createdAt.toISOString(),
  ...(row.finishedAt && { finishedAt: row.finishedAt.toISOString() }),
});

/** The user's latest model check, if they ever had one. */
export async function latestDiscovery(userId: string, tx?: Tx): Promise<ModelDiscovery | null> {
  const [row] = await (tx ?? db())
    .select()
    .from(modelDiscoveries)
    .where(eq(modelDiscoveries.userId, userId))
    .orderBy(desc(modelDiscoveries.createdAt))
    .limit(1);
  return row ? toDiscovery(row) : null;
}

/** Whose secrets a check runs with, and the workspace it was asked from (if any). */
export type DiscoveryOwner = { userId: string; workspaceId: string | null };

/**
 * Queue a model check with the user's model secrets when `trigger` calls for
 * one, and return their latest check (the new one, or the one that already
 * covers the request).
 *
 * - Any trigger: a check that hasn't fetched its assignment yet covers it,
 *   because it reads the user's secrets when it starts.
 * - `manual`: a running check covers it too. Otherwise one is queued, even
 *   with no worker online.
 * - `secrets`: a running check may have the old secrets, so another is
 *   queued, if a worker is online.
 * - `auto`: only when the catalog needs one (a runtime never reported, or its
 *   last report is old or predates an online worker's start) or the models at
 *   one of the user's endpoints are still to be read, a worker is online, and
 *   the user had no check in the last `AUTO_RETRY_MS` unless a worker started
 *   after it.
 */
export async function requestDiscovery(
  owner: DiscoveryOwner,
  trigger: ModelDiscovery["trigger"]
): Promise<ModelDiscovery | null> {
  const { userId, workspaceId } = owner;
  return db().transaction(async (tx) => {
    const [latest] = await tx
      .select({
        row: modelDiscoveries,
        recent: sql<boolean>`${modelDiscoveries.createdAt} > ${ago(AUTO_RETRY_MS)}`.mapWith(Boolean),
      })
      .from(modelDiscoveries)
      .where(eq(modelDiscoveries.userId, userId))
      .orderBy(desc(modelDiscoveries.createdAt))
      .limit(1);
    const current = latest ? toDiscovery(latest.row) : null;
    const active = latest && isActive(latest.row.status);
    if (active && !latest.row.attached) return current;
    if (active && trigger !== "secrets") return current;
    if (trigger === "auto") {
      // A worker that started since the last check gets one right away.
      const started = await lastWorkerStart(tx, owner);
      const restarted = !!started && !!latest && latest.row.createdAt < started;
      if (latest?.recent && !restarted) return current;
      const needed = (await catalogNeedsDiscovery(tx, MAX_REPORT_AGE_MS, started)) || (await hasUnreadEndpoint(tx, userId));
      if (!needed) return current;
    }
    // Only a person asking waits for a worker to come up; the check fails
    // after the queue timeout if none does.
    if (trigger !== "manual" && !(await workerOnline(tx, owner))) return current;

    await tx
      .delete(modelDiscoveries)
      .where(
        and(
          eq(modelDiscoveries.userId, userId),
          notInArray(modelDiscoveries.status, [...ACTIVE_RUN_STATUSES]),
          lt(modelDiscoveries.createdAt, ago(RETENTION_MS))
        )
      );
    const [row] = await tx
      .insert(modelDiscoveries)
      .values({
        id: `${PREFIX}${randomUUID()}`,
        workspaceId,
        userId,
        status: "queued",
        trigger,
        leaseExpiresAt: leaseFor(QUEUE_TIMEOUT_MS),
      })
      .returning();
    // Wakes the workers' long-polls once the transaction commits.
    await signal(tx, { topic: "dispatch", type: "queued" });
    return toDiscovery(row);
  });
}

/** Online, taking runs, and there for the owner's checks (worker-organizations.ts). */
const onlineFor = (owner: DiscoveryOwner) =>
  and(
    sql`${workers.lastSeenAt} > ${ago(WORKER_LEASE_MS)}`,
    workerIsReady,
    servesOwner(joinedWorker, owner)
  );

/** When the newest online worker process that could run the check started, or null when none is online. */
async function lastWorkerStart(tx: Tx, owner: DiscoveryOwner): Promise<Date | null> {
  const [row] = await tx
    .select({ startedAt: sql<Date | null>`max(${workers.startedAt})`.mapWith(workers.startedAt) })
    .from(workers)
    .leftJoin(externalWorkers, eq(externalWorkers.id, workers.id))
    .where(onlineFor(owner));
  return row?.startedAt ?? null;
}

async function workerOnline(tx: Tx, owner: DiscoveryOwner): Promise<boolean> {
  const rows = await tx
    .select({ id: workers.id })
    .from(workers)
    .leftJoin(externalWorkers, eq(externalWorkers.id, workers.id))
    .where(onlineFor(owner))
    .limit(1);
  return rows.length > 0;
}

/**
 * Claim up to `slots` queued checks for `worker`, in the claim's
 * transaction. Returned as runs: the worker starts a sandbox for each.
 */
export async function claimDiscoveries(
  tx: Tx,
  worker: ServingWorker & { id: string },
  slots: number,
  /** Workers that go first (`claimantsBefore`): what they would take is theirs. */
  before: ServingWorker[]
): Promise<ClaimedRun[]> {
  if (slots <= 0) return [];
  const candidates = await tx
    .select()
    .from(modelDiscoveries)
    .where(
      and(
        eq(modelDiscoveries.status, "queued"),
        isNull(modelDiscoveries.workerId),
        lt(modelDiscoveries.dispatchAttempts, MAX_DISPATCH_ATTEMPTS),
        servesCheck(worker),
        ...before.map((other) => not(servesCheck(other)))
      )
    )
    .orderBy(asc(modelDiscoveries.createdAt))
    .limit(slots);

  const claimed: ClaimedRun[] = [];
  for (const check of candidates) {
    const token = randomBytes(32).toString("base64url");
    const attempt = check.dispatchAttempts + 1;
    await tx
      .update(modelDiscoveries)
      .set({
        workerId: worker.id,
        claimedAt: sql`now()`,
        dispatchAttempts: attempt,
        tokenHash: hashToken(token).toString("hex"),
        leaseExpiresAt: leaseFor(PROVISION_LEASE_MS),
      })
      .where(eq(modelDiscoveries.id, check.id));
    claimed.push({
      runId: check.id,
      attempt,
      token,
      timeoutMs: SANDBOX_TIMEOUT_MS,
    });
  }
  return claimed;
}

/**
 * The heartbeat's part for checks: which of the worker's check sandboxes to
 * destroy, and the checks it claimed but never reported (a lost claim
 * response), which are requeued.
 */
export async function reconcileDiscoveries(
  workerId: string,
  sandboxes: SandboxReport[]
): Promise<{ runId: string; attempt: number }[]> {
  const ids = sandboxes.map((sandbox) => sandbox.runId);
  const rows = ids.length
    ? await db().select().from(modelDiscoveries).where(inArray(modelDiscoveries.id, ids))
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const destroy: { runId: string; attempt: number }[] = [];
  for (const sandbox of sandboxes) {
    const check = byId.get(sandbox.runId);
    if (
      !check ||
      !isActive(check.status) ||
      check.workerId !== workerId ||
      check.dispatchAttempts !== sandbox.attempt
    ) {
      destroy.push({ runId: sandbox.runId, attempt: sandbox.attempt });
    } else if (stillCreating(check, sandbox)) {
      await db()
        .update(modelDiscoveries)
        .set({ leaseExpiresAt: provisionLeaseFor(check) })
        .where(and(eq(modelDiscoveries.id, check.id), eq(modelDiscoveries.attached, false)));
    }
  }

  const unacknowledged = and(
    eq(modelDiscoveries.workerId, workerId),
    eq(modelDiscoveries.attached, false),
    inArray(modelDiscoveries.status, ACTIVE_RUN_STATUSES),
    lt(modelDiscoveries.claimedAt, ago(CLAIM_ACK_MS))
  );
  const lost = await db()
    .select({ id: modelDiscoveries.id })
    .from(modelDiscoveries)
    .where(unacknowledged)
    .limit(100);
  const reported = new Set(ids);
  for (const { id } of lost) {
    if (reported.has(id)) continue;
    await db().transaction(async (tx) => {
      const [check] = await tx
        .select()
        .from(modelDiscoveries)
        .where(and(eq(modelDiscoveries.id, id), unacknowledged));
      if (check) await requeueOrFail(tx, check);
    });
  }
  return destroy;
}

/** A check's sandbox couldn't be created, or stopped. The worker is already verified. */
export async function discoverySandboxExited(
  workerId: string,
  id: string,
  exit: Omit<SandboxExit, "instanceId">
): Promise<void> {
  await db().transaction(async (tx) => {
    const check = await lockDiscovery(tx, id);
    if (
      !check ||
      !isActive(check.status) ||
      check.workerId !== workerId ||
      check.dispatchAttempts !== exit.attempt
    ) {
      return;
    }
    const reason = exit.reason ? `: ${exit.reason}` : ".";
    if (exit.stage === "create") {
      await requeueOrFail(tx, check, `The sandbox couldn't be created${reason}`);
      return;
    }
    // A runner that reported has already completed the check.
    await finishDiscovery(tx, check.id, "failed", `The runner stopped before reporting models${reason}`);
  });
}

/**
 * Close checks whose lease expired and requeue the unattached ones whose
 * worker went offline. Run by the backend's sweeper with the runs'.
 */
export async function sweepDiscoveries(): Promise<void> {
  const expired = await db()
    .select({ id: modelDiscoveries.id })
    .from(modelDiscoveries)
    .where(
      and(
        inArray(modelDiscoveries.status, ACTIVE_RUN_STATUSES),
        lt(modelDiscoveries.leaseExpiresAt, sql`now()`)
      )
    )
    .limit(100);
  for (const { id } of expired) {
    await db().transaction(async (tx) => {
      const [check] = await tx
        .select()
        .from(modelDiscoveries)
        .where(
          and(
            eq(modelDiscoveries.id, id),
            inArray(modelDiscoveries.status, ACTIVE_RUN_STATUSES),
            lt(modelDiscoveries.leaseExpiresAt, sql`now()`)
          )
        );
      if (!check) return;
      if (!check.workerId) {
        await finishDiscovery(tx, check.id, "failed", "No worker picked up the model check.");
      } else if (!check.attached) {
        await requeueOrFail(tx, check);
      } else {
        await finishDiscovery(tx, check.id, "failed", "The runner didn't report its models in time.");
      }
    });
  }

  const stale = await db()
    .select({ id: modelDiscoveries.id })
    .from(modelDiscoveries)
    .leftJoin(workers, eq(workers.id, modelDiscoveries.workerId))
    .where(
      and(
        inArray(modelDiscoveries.status, ACTIVE_RUN_STATUSES),
        eq(modelDiscoveries.attached, false),
        sql`${modelDiscoveries.workerId} is not null`,
        sql`(${workers.id} is null or ${workers.lastSeenAt} < ${ago(WORKER_LEASE_MS)})`
      )
    )
    .limit(100);
  for (const { id } of stale) {
    await db().transaction(async (tx) => {
      const [check] = await tx
        .select()
        .from(modelDiscoveries)
        .where(
          and(
            eq(modelDiscoveries.id, id),
            inArray(modelDiscoveries.status, ACTIVE_RUN_STATUSES),
            eq(modelDiscoveries.attached, false),
            sql`${modelDiscoveries.workerId} is not null`
          )
        );
      if (check) await requeueOrFail(tx, check);
    });
  }
}

/**
 * The models the user can reach changed with their secrets: queue a model
 * check, so the pickers follow without waiting for a run. Never throws: the
 * secrets are saved either way.
 */
export async function checkModels(userId: string): Promise<void> {
  try {
    await requestDiscovery({ userId, workspaceId: null }, "secrets");
  } catch (error) {
    console.error(`[model-secrets] Couldn't queue a model check for user ${userId}:`, error);
  }
}

/** The user looks at endpoints whose models aren't read: queue an automatic check, which doesn't repeat itself. Never throws. */
export async function checkUnreadModels(userId: string): Promise<void> {
  try {
    await requestDiscovery({ userId, workspaceId: null }, "auto");
  } catch (error) {
    console.error(`[model-secrets] Couldn't queue a model check for user ${userId}:`, error);
  }
}

/** `GET /api/runner/runs/:id` for a check: the runner starts it. */
export async function getDiscoveryAssignment(
  id: string,
  token: string | null
): Promise<RunnerAccess<DiscoveryAssignment>> {
  return db().transaction(async (tx) => {
    const check = await authorize(tx, id, token);
    if (!check) return { status: "not-found" };
    if (!isActive(check.status)) return { status: "closed" };
    await tx
      .update(modelDiscoveries)
      .set({ attached: true, status: "running", leaseExpiresAt: leaseFor(CHECK_LEASE_MS) })
      .where(eq(modelDiscoveries.id, check.id));
    // A check queued before model secrets belonged to users has no user:
    // it runs with the worker's own credentials.
    const secrets = await loadUserModelSecrets(tx, check.userId);
    const modelEndpoints = assignedEndpoints(secrets);
    return {
      status: "ok",
      value: {
        discoveryId: check.id,
        modelSecrets: modelSecretValues(secrets),
        ...(modelEndpoints.length && { modelEndpoints }),
      },
    };
  });
}

/**
 * `POST /api/runner/runs/:id/runtimes` for a check: store the models and end
 * the check. It fails when no runtime reported any (each one's discovery
 * failed; the runner's log says why).
 */
export async function reportDiscoveryModels(
  id: string,
  token: string | null,
  report: RuntimeModelsReport
): Promise<RunnerAccess<null>> {
  const check = await authorize(null, id, token);
  if (!check) return { status: "not-found" };
  if (!isActive(check.status)) return { status: "closed" };
  const saved = await saveRuntimeModels(id, report);
  if (report.endpoints) await saveEndpointReports(check.userId, report.endpoints);
  // A runner that knows of endpoints reports them when it was given any.
  else await saveEndpointsNotRead(check.userId, check.claimedAt);
  await db().transaction(async (tx) => {
    const locked = await lockDiscovery(tx, id);
    if (!locked || !isActive(locked.status)) return;
    if (saved) await finishDiscovery(tx, id, "completed");
    else await finishDiscovery(tx, id, "failed", "No runtime reported its models. The runner's log says why.");
  });
  return { status: "ok", value: null };
}

async function lockDiscovery(tx: Tx, id: string): Promise<ModelDiscoveryRow | null> {
  const [row] = await tx
    .select()
    .from(modelDiscoveries)
    .where(eq(modelDiscoveries.id, id));
  return row ?? null;
}

/** The check behind a runner request, if `token` is its current token. Locks it with `tx`. */
async function authorize(tx: Tx | null, id: string, token: string | null) {
  if (!token || !isDiscoveryId(id)) return null;
  const check = tx
    ? await lockDiscovery(tx, id)
    : ((await db().select().from(modelDiscoveries).where(eq(modelDiscoveries.id, id)))[0] ?? null);
  if (!check?.tokenHash) return null;
  const expected = Buffer.from(check.tokenHash, "hex");
  const actual = hashToken(token);
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? check : null;
}

async function finishDiscovery(
  tx: Tx,
  id: string,
  status: "completed" | "failed",
  error?: string
) {
  await tx
    .update(modelDiscoveries)
    .set({ status, error: error ?? null, finishedAt: sql`now()` })
    .where(eq(modelDiscoveries.id, id));
}

/** Put an unattached check back in the queue, or fail it once out of attempts. */
async function requeueOrFail(
  tx: Tx,
  check: ModelDiscoveryRow,
  failure = "The sandbox didn't start."
) {
  if (check.dispatchAttempts >= MAX_DISPATCH_ATTEMPTS) {
    await finishDiscovery(tx, check.id, "failed", failure);
    return;
  }
  await tx
    .update(modelDiscoveries)
    .set({
      workerId: null,
      claimedAt: null,
      tokenHash: null,
      leaseExpiresAt: leaseFor(QUEUE_TIMEOUT_MS),
    })
    .where(eq(modelDiscoveries.id, check.id));
  await signal(tx, { topic: "dispatch", type: "queued" });
}
