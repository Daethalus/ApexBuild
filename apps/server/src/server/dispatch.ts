// Dispatch: workers claim queued runs, start a sandbox for each and clean up
// after them. The backend never starts a process itself; it only stores the
// queue and answers the workers' outbound requests.
//
// The run's `status` stays `queued` until the runner reports `run-started`.
// The dispatch phases are derived from `worker_id` and `attached`:
//
//   waiting       queued, worker_id null
//   provisioning  worker_id set, attached false
//   starting      attached true, status queued
//   running       status running
//
// Model checks (`discoveries.ts`) go through the same endpoints: a claim hands
// them out after the runs, and heartbeats and exits for `discovery-` ids are
// handled there.
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { and, asc, eq, inArray, isNull, lt, not, sql } from "drizzle-orm";

import {
  isSandboxIsolation,
  type ClaimRequest,
  type ClaimResponse,
  type ClaimedRun,
  type Heartbeat,
  type HeartbeatResponse,
  type SandboxExit,
  WORKER_SHUT_DOWN,
  type SandboxIssueReport,
  type SandboxReport,
  type WorkerIdentity,
} from "@apex/protocol/dispatch";
import { MAX_RUN_ISSUE_OUTPUT_CHARS } from "@apex/protocol/run-issues";

import { ago, db, type Tx } from "./db/index.ts";
import { ACTIVE_RUN_STATUSES, runIssues, type RunRow, runs, sessions, workerInstances, workers } from "./db/schema.ts";
import { currentBuild } from "./config.ts";
import { claimDiscoveries, discoverySandboxExited, isDiscoveryId, reconcileDiscoveries } from "./discoveries.ts";
import { isDraining, onDrain, serverStoppedReason } from "./lifecycle.ts";
import { clearQueueNotice, finishRun, isActive, leaseFor, lockRun, requeueRunInTx } from "./runs.ts";
import { copiesForRun, copiesToDelete } from "./repository-copies.ts";
import { parseRunIssueReport, recordReportedIssue, recordRunIssue, tail } from "./run-issues.ts";
import { answerSessionData } from "./session-files-store.ts";
import { signal, watch } from "./signals.ts";
import { SERVER_STOPPED_ISSUE } from "./watchdog-kinds.ts";
import { openClaim, waitingBeside } from "./worker-claims.ts";
import { hasImageForRun, hasOwnImage, readyImageFor, syncWorkerImages } from "./worker-images.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";
import { servesRun, servingWorker } from "./worker-organizations.ts";
import { ENGINE, parseCapabilities, parseImages, parseLoad, parseSessionData, parseStatus, parseUpdate, parseVersion } from "./worker-report.ts";
import { installId, loadWorkerSettings, readinessOf } from "./worker-settings-store.ts";
import { syncWorkerUpdate } from "./worker-updates.ts";
import {
  assertCurrentWorker,
  assertNotRevoked,
  BUILT_IN_WORKER,
  takenOver,
  type WorkerCaller,
  type WorkerCredential,
  WorkerError,
} from "./worker-token.ts";

// Re-exported for the stores and the dispatcher's callers; the values live in
// their own modules so they can be read without importing this one.
export { WORKER_LEASE_MS, WorkerError };

const envMs = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** Longest wait for a claim, for model checks. Reset by a requeue. */
export const QUEUE_TIMEOUT_MS = envMs("APEX_QUEUE_TIMEOUT_MS", 120_000);
/**
 * How often a run nobody has claimed checks why it still waits (every slot
 * busy, no worker online, the image not ready) and tells its session when
 * that changed. A run never times out in the queue: it waits until a worker
 * claims it or someone cancels it.
 */
export const QUEUE_CHECK_MS = envMs("APEX_QUEUE_CHECK_MS", 5_000);
/** From the claim to the runner fetching its assignment. */
export const PROVISION_LEASE_MS = envMs("APEX_PROVISION_LEASE_MS", 120_000);
/**
 * The longest a sandbox may take to be created, from the claim. While its
 * worker says it is at it, the provisioning lease is extended up to here:
 * unpacking a session's files or a large image takes minutes.
 */
export const MAX_PROVISION_MS = envMs("APEX_MAX_PROVISION_MS", 15 * 60_000);
/** Claims per run. */
export const MAX_DISPATCH_ATTEMPTS = envMs("APEX_MAX_DISPATCH_ATTEMPTS", 2);
/** Long-poll duration. */
export const CLAIM_WAIT_MS = envMs("APEX_CLAIM_WAIT_MS", 25_000);
/** Grace before an unreported claim is requeued. */
export const CLAIM_ACK_MS = envMs("APEX_CLAIM_ACK_MS", 15_000);
/**
 * Backstop for a sandbox whose runner never ends (a stuck run, a hung
 * sandbox): a day, not a limit on a live run. A runner that keeps working
 * renews its run's lease with every heartbeat, so only this timer ends a
 * sandbox that never finishes; raise or lower it with the env variable.
 */
export const SANDBOX_TIMEOUT_MS = envMs("APEX_SANDBOX_TIMEOUT_MS", 24 * 60 * 60_000);

const MAX_REASON_CHARS = 300;
const MAX_SLOTS = 32;
const MAX_SANDBOXES = 128;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown, max = 128): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const isSlots = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_SLOTS;

export function parseIdentity(raw: unknown): WorkerIdentity | null {
  if (!isObject(raw) || !isId(raw.instanceId, 128)) return null;
  return { instanceId: raw.instanceId };
}

export function parseClaimRequest(raw: unknown): ClaimRequest | null {
  const identity = parseIdentity(raw);
  if (!identity || !isObject(raw) || !isSlots(raw.slots)) return null;
  if (!isId(raw.provider, 64) || !isSandboxIsolation(raw.isolation)) return null;
  return {
    ...identity,
    slots: raw.slots as number,
    provider: raw.provider,
    isolation: raw.isolation,
    ...(typeof raw.engine === "string" && ENGINE.test(raw.engine) && { engine: raw.engine }),
  };
}

export function parseHeartbeat(raw: unknown): Heartbeat | null {
  const identity = parseIdentity(raw);
  if (!identity || !isObject(raw)) return null;
  if (!isId(raw.provider, 64) || !isSlots(raw.slots)) return null;
  if (!isSandboxIsolation(raw.isolation)) return null;
  if (!Array.isArray(raw.sandboxes) || raw.sandboxes.length > MAX_SANDBOXES) return null;
  const sandboxes: SandboxReport[] = [];
  for (const item of raw.sandboxes) {
    if (!isObject(item) || !isId(item.runId) || !Number.isSafeInteger(item.attempt)) return null;
    if ((item.attempt as number) < 1) return null;
    if (item.state !== "creating" && item.state !== "running") return null;
    if (item.sandboxId !== undefined && !isId(item.sandboxId, 256)) return null;
    sandboxes.push({
      runId: item.runId,
      attempt: item.attempt as number,
      ...(typeof item.sandboxId === "string" && { sandboxId: item.sandboxId }),
      state: item.state,
    });
  }
  // The rest is dropped when it is malformed: it must not cost the worker its lease.
  const capabilities = parseCapabilities(raw.capabilities);
  const status = parseStatus(raw.status);
  const load = parseLoad(raw.load);
  const images = parseImages(raw.images);
  const sessionData = parseSessionData(raw.sessionData);
  const version = parseVersion(raw.version);
  const update = parseUpdate(raw.update);
  return {
    ...identity,
    provider: raw.provider,
    isolation: raw.isolation,
    slots: raw.slots as number,
    sandboxes,
    ...(capabilities && { capabilities }),
    ...(status && { status }),
    ...(load && { load }),
    ...(images && { images }),
    ...(sessionData && { sessionData }),
    ...(version && { version }),
    ...(update && { update }),
  };
}

export function parseSandboxExit(raw: unknown): SandboxExit | null {
  const identity = parseIdentity(raw);
  if (!identity || !isObject(raw)) return null;
  if (!Number.isSafeInteger(raw.attempt) || (raw.attempt as number) < 1) return null;
  if (raw.stage !== "create" && raw.stage !== "run") return null;
  if (raw.reason !== undefined && typeof raw.reason !== "string") return null;
  // The diagnostics are best effort: a malformed one is dropped, never refused.
  const exitCode = Number.isSafeInteger(raw.exitCode) ? (raw.exitCode as number) : undefined;
  const signal =
    typeof raw.signal === "string" && /^[A-Z0-9]{1,16}$/.test(raw.signal) ? raw.signal : undefined;
  const output =
    typeof raw.output === "string" && raw.output
      ? tail(raw.output, MAX_RUN_ISSUE_OUTPUT_CHARS)
      : undefined;
  const ranMs =
    Number.isSafeInteger(raw.ranMs) && (raw.ranMs as number) >= 0
      ? (raw.ranMs as number)
      : undefined;
  return {
    ...identity,
    attempt: raw.attempt as number,
    stage: raw.stage,
    ...(typeof raw.reason === "string" && { reason: cleanReason(raw.reason) }),
    ...(exitCode !== undefined && { exitCode }),
    ...(signal && { signal }),
    ...(output && { output }),
    ...(ranMs !== undefined && { ranMs }),
  };
}

/** Checks the body of `POST /api/worker/sandboxes/:runId/issues`. */
export function parseSandboxIssueReport(raw: unknown): SandboxIssueReport | null {
  const identity = parseIdentity(raw);
  if (!identity || !isObject(raw)) return null;
  if (!Number.isSafeInteger(raw.attempt) || (raw.attempt as number) < 1) return null;
  const report = parseRunIssueReport(raw);
  if (!report) return null;
  return { ...identity, attempt: raw.attempt as number, ...report };
}

type ExitReport = Omit<SandboxExit, "instanceId">;

/** The exit's diagnostics, as a run issue's details. */
function exitDetails(exit: ExitReport): Record<string, unknown> {
  return {
    stage: exit.stage,
    reason: exit.reason ?? null,
    exitCode: exit.exitCode ?? null,
    signal: exit.signal ?? null,
    ranMs: exit.ranMs ?? null,
    ...(exit.output && { output: exit.output }),
  };
}

/** An exit that says something went wrong (a clean exit after a reply doesn't). */
const exitedBadly = (exit: ExitReport) =>
  !!exit.reason || !!exit.signal || (exit.exitCode !== undefined && exit.exitCode !== 0);

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Trim a user-facing reason to the protocol's limit. */
function cleanReason(reason: string | undefined): string | undefined {
  const line = reason?.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS - 1)}…` : line;
}

/**
 * Register the request's process as the current instance of its worker. The
 * first request from a new `instanceId` takes the worker over; requests from
 * an older instance get 409 and should exit.
 */
async function registerWorker(
  identity: WorkerCaller,
  info: Partial<
    Pick<
      typeof workers.$inferInsert,
      "provider" | "isolation" | "slots" | "active" | "capabilities" | "status" | "load" | "sessionData"
    >
  >
): Promise<void> {
  await db().transaction(async (tx) => {
    await assertNotRevoked(tx, identity);
    const inserted = await tx
      .insert(workerInstances)
      .values({ workerId: identity.workerId, instanceId: identity.instanceId })
      .onConflictDoNothing()
      .returning({ instanceId: workerInstances.instanceId });
    const newInstance = inserted.length > 0;

    const [worker] = await tx.select().from(workers).where(eq(workers.id, identity.workerId));
    if (worker && worker.instanceId !== identity.instanceId && !newInstance) throw takenOver();
    if (!worker) {
      await tx.insert(workers).values({
        provider: "unknown",
        slots: 1,
        ...info,
        id: identity.workerId,
        instanceId: identity.instanceId,
      });
      return;
    }
    const now = new Date();
    // What another process said about itself isn't true of this one.
    const started = newInstance && {
      instanceId: identity.instanceId,
      startedAt: now,
      capabilities: null,
      status: null,
      load: null,
      sessionData: null,
    };
    // Reports mostly repeat the last one: only what is new is written again.
    const changed = Object.fromEntries(
      Object.entries(info).filter(([name, value]) => !isDeepStrictEqual(worker[name as keyof typeof info], value))
    );
    await tx
      .update(workers)
      .set({ ...started, ...(newInstance ? info : changed), lastSeenAt: now })
      .where(eq(workers.id, identity.workerId));
    // It may take runs now, also because it caught up with its settings, and may
    // have a claim waiting. Or it no longer does, and holds none back from others.
    const { status } = info;
    if (status && (status.state === "ready" || worker.status?.state === "ready") && !isDeepStrictEqual(worker.status, status)) {
      await signal(tx, { topic: "dispatch", type: "workers" });
    }
  });
}

/**
 * `POST /api/worker/claim`: hand up to `slots` queued runs to the worker,
 * long-polling for `CLAIM_WAIT_MS` when none is queued.
 */
export async function claimRuns(
  caller: WorkerCaller,
  request: Omit<ClaimRequest, "instanceId">,
  abortSignal: AbortSignal
): Promise<ClaimResponse> {
  // A draining server hands out nothing. An empty answer would make an
  // external worker ask again at once, until the server is gone.
  if (isDraining()) throw new WorkerError("The server is shutting down.", 503);
  // A claim sends free slots, a heartbeat the worker's capacity: only the
  // heartbeat updates the row's slots.
  await registerWorker(caller, { provider: request.provider, isolation: request.isolation });

  // Watch before the first attempt, so a run queued in between is not missed.
  // A signal can also land while a claim is running, before there is a wait
  // to end, so it is remembered in `pending` and checked before waiting.
  let pending = false;
  let wake: (() => void) | null = null;
  const onSignal = () => {
    pending = true;
    wake?.();
  };
  const unwatch = await watch("dispatch", { onSignal });
  // A drain wakes the wait below, and the loop then answers `[]`.
  const offDrain = onDrain("worker claims", onSignal);
  const claim = openClaim(caller.workerId, onSignal);
  /** It has free slots left and claims again at once. */
  let room = false;
  const deadline = Date.now() + CLAIM_WAIT_MS;
  try {
    for (;;) {
      if (abortSignal.aborted || isDraining()) return { runs: [] };
      pending = false;
      const claimed = await claimBatch(caller, request);
      if (claimed.length) {
        room = claimed.length < request.slots;
        return { runs: claimed };
      }
      // A run was queued after this claim looked: try again right away.
      if (pending) continue;

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        room = true;
        return { runs: [] };
      }
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          abortSignal.removeEventListener("abort", finish);
          wake = null;
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        wake = finish;
        abortSignal.addEventListener("abort", finish, { once: true });
      });
    }
  } finally {
    offDrain();
    unwatch();
    claim.answered(room);
  }
}

/** What a worker takes now, by its settings and whose work it is there for. Null: nothing. */
async function claimantOf(tx: Tx, workerId: string) {
  // Turned off, or not able to run agents the way its settings say. Read for
  // every batch, so a waiting claim follows a change.
  const { value: settings, ...stored } = await loadWorkerSettings(tx, workerId);
  const [row] = await tx
    .select({ status: workers.status, version: workers.version })
    .from(workers)
    .where(eq(workers.id, workerId));
  const status = row?.status ?? null;
  if (readinessOf({ ...stored, value: settings }, status).state !== "ready") return null;
  // Only a worker that says where it is has images, and only for containers.
  const reportsImages = status !== null && settings.runtime === "container";
  const worker = { ...(await servingWorker(tx, workerId)), id: workerId };
  const own = currentBuild()?.id;
  return {
    worker,
    settings,
    reportsImages,
    /** It has an older build than this server, which it follows once it has no runs (`worker-updates.ts`). */
    behind: workerId !== BUILT_IN_WORKER && !!own && row?.version?.build !== own,
    takesRun: sql`(${servesRun(worker)} and ${hasImageForRun(workerId, reportsImages)})`,
  };
}

type Claimant = NonNullable<Awaited<ReturnType<typeof claimantOf>>>;

/**
 * The workers that go before this one: with a higher priority, and waiting for
 * work now. What they would take is left to them. Once one is full, off or
 * gone, its claim is closed and this one is woken (`worker-claims.ts`).
 *
 * For a model check the build counts before the priority: an older runner may
 * not know how to read everything this server asks of it, and says nothing.
 */
async function claimantsBefore(tx: Tx, { worker, settings, behind }: Claimant) {
  const others = (await Promise.all(waitingBeside(worker.id).map((id) => claimantOf(tx, id)))).filter((other) => other !== null);
  const isFirst = (other: Claimant) => other.settings.priority > settings.priority;
  return {
    runs: others.filter(isFirst),
    checks: others.filter((other) => (other.behind === behind ? isFirst(other) : behind)),
  };
}

async function claimBatch(
  caller: WorkerCaller,
  { slots, isolation, engine }: Omit<ClaimRequest, "instanceId">
): Promise<ClaimedRun[]> {
  const { workerId } = caller;
  return db().transaction(async (tx) => {
    // The claim may have waited: the worker can be removed or taken over since.
    await assertCurrentWorker(tx, caller);
    const claimant = await claimantOf(tx, workerId);
    if (!claimant) return [];
    const { worker, settings, reportsImages, takesRun } = claimant;
    const before = await claimantsBefore(tx, claimant);
    const candidates = await tx
      .select({
        run: runs,
        kind: sessions.kind,
        workspaceId: sessions.workspaceId,
        userId: sessions.userId,
        // Null: the default image.
        imageId: reportsImages
          ? sql<string | null>`case when ${hasOwnImage} then ${readyImageFor(workerId)} end`
          : sql<null>`null`,
      })
      .from(runs)
      .innerJoin(sessions, eq(sessions.id, runs.sessionId))
      .where(
        and(
          eq(runs.status, "queued"),
          isNull(runs.workerId),
          eq(runs.cancelRequested, false),
          lt(runs.dispatchAttempts, MAX_DISPATCH_ATTEMPTS),
          takesRun,
          ...before.runs.map((other) => not(other.takesRun))
        )
      )
      .orderBy(asc(runs.createdAt))
      .limit(slots);

    const claimed: ClaimedRun[] = [];
    for (const { run, kind, workspaceId, userId, imageId } of candidates) {
      const token = randomBytes(32).toString("base64url");
      const attempt = run.dispatchAttempts + 1;
      await tx
        .update(runs)
        .set({
          workerId,
          claimedAt: new Date(),
          dispatchAttempts: attempt,
          tokenHash: hashToken(token),
          isolation,
          engine: engine ?? null,
          leaseExpiresAt: leaseFor(PROVISION_LEASE_MS),
        })
        .where(eq(runs.id, run.id));
      // The session stops saying why it waited ("All 4 worker slots are in use").
      await clearQueueNotice(tx, run);
      const copies = await copiesForRun(tx, { id: run.sessionId, workspaceId, userId }, settings);
      claimed.push({
        runId: run.id,
        attempt,
        token,
        timeoutMs: SANDBOX_TIMEOUT_MS,
        session: { id: run.sessionId, kind },
        ...(imageId && { imageId }),
        ...(copies.length && { repositories: copies }),
      });
    }
    // Model checks take the slots runs left: a reply someone waits for comes first.
    claimed.push(...(await claimDiscoveries(tx, worker, slots - claimed.length, before.checks.map((other) => other.worker))));
    return claimed;
  });
}

type Provisioning = Pick<RunRow, "claimedAt" | "leaseExpiresAt" | "attached" | "cancelRequested">;

/** The lease of a claim whose sandbox is still being created: never past `MAX_PROVISION_MS`. */
export const provisionLeaseFor = (run: Pick<Provisioning, "claimedAt">): Date =>
  new Date(Math.min(Date.now() + PROVISION_LEASE_MS, (run.claimedAt?.getTime() ?? 0) + MAX_PROVISION_MS));

/**
 * Whether to extend that lease now. Not with every heartbeat, which would be a
 * write each: once half of it is over.
 */
export const stillCreating = (
  run: Omit<Provisioning, "cancelRequested"> & { cancelRequested?: boolean },
  sandbox: SandboxReport
): boolean =>
  sandbox.state === "creating" &&
  !run.attached &&
  !run.cancelRequested &&
  provisionLeaseFor(run).getTime() - run.leaseExpiresAt.getTime() > PROVISION_LEASE_MS / 2;

/**
 * `POST /api/worker/heartbeat`: record what the worker holds, destroy what it
 * no longer should, and requeue claims whose response never reached it. The
 * answer also has the worker's settings, the images it should have and what to
 * do with the session files it reported (docs/runtimes.md).
 */
export async function heartbeat(
  caller: WorkerCaller,
  report: Omit<Heartbeat, "instanceId">
): Promise<HeartbeatResponse> {
  const { workerId } = caller;
  await registerWorker(caller, {
    slots: report.slots,
    provider: report.provider,
    isolation: report.isolation,
    active: report.sandboxes.length,
    ...(report.capabilities && { capabilities: report.capabilities }),
    ...(report.status && { status: report.status }),
    ...(report.load && { load: report.load }),
    ...(report.sessionData && {
      sessionData: {
        sessions: new Set(report.sessionData.items.map((item) => item.sessionId)).size,
        bytes: report.sessionData.items.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
        ...(report.sessionData.copies?.length && {
          copies: {
            count: report.sessionData.copies.length,
            bytes: report.sessionData.copies.reduce((sum, copy) => sum + (copy.bytes ?? 0), 0),
          },
        }),
      },
    }),
  });
  const settings = await loadWorkerSettings(db(), workerId);

  const checks = report.sandboxes.filter((sandbox) => isDiscoveryId(sandbox.runId));
  const sandboxes = report.sandboxes.filter((sandbox) => !isDiscoveryId(sandbox.runId));
  const destroy: HeartbeatResponse["destroy"] = await reconcileDiscoveries(workerId, checks);

  const ids = sandboxes.map((sandbox) => sandbox.runId);
  const rows = ids.length
    ? await db().select().from(runs).where(inArray(runs.id, ids))
    : [];
  const byId = new Map(rows.map((run) => [run.id, run]));
  const seen: string[] = [];

  for (const sandbox of sandboxes) {
    const run = byId.get(sandbox.runId);
    if (
      !run ||
      !isActive(run.status) ||
      run.workerId !== workerId ||
      run.dispatchAttempts !== sandbox.attempt
    ) {
      destroy.push({ runId: sandbox.runId, attempt: sandbox.attempt });
      continue;
    }
    if (sandbox.sandboxId && !run.sandboxId) {
      await db()
        .update(runs)
        .set({ sandboxId: sandbox.sandboxId })
        .where(and(eq(runs.id, run.id), isNull(runs.sandboxId)));
    }
    if (stillCreating(run, sandbox)) {
      await db()
        .update(runs)
        .set({ leaseExpiresAt: provisionLeaseFor(run) })
        // Its runner may have started since, with a lease of its own.
        .where(and(eq(runs.id, run.id), eq(runs.attached, false), eq(runs.cancelRequested, false)));
    }
    seen.push(run.id);
  }
  // When the worker last listed each sandbox: a run that goes silent while
  // its sandbox is still listed hung or lost its network.
  // Never waits on a run's lock: a locked run is busy with its runner, and
  // the next heartbeat updates it.
  if (seen.length) {
    const free = db()
      .select({ id: runs.id })
      .from(runs)
      .where(inArray(runs.id, seen));
    await db().update(runs).set({ sandboxSeenAt: sql`now()` }).where(inArray(runs.id, free));
  }

  // A claim whose response was lost is not in the report; give the worker
  // CLAIM_ACK_MS to report it before another claim is handed out.
  const reported = new Set(ids);
  const lost = await db()
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.workerId, workerId),
        eq(runs.attached, false),
        inArray(runs.status, ACTIVE_RUN_STATUSES),
        lt(runs.claimedAt, ago(CLAIM_ACK_MS))
      )
    )
    .limit(100);
  for (const { id } of lost) {
    if (reported.has(id)) continue;
    await db().transaction(async (tx) => {
      const run = await lockLostClaim(tx, id, workerId);
      if (!run) return;
      if (run.cancelRequested) await finishRun(tx, run, "cancelled");
      else {
        await requeueOrFail(
          tx,
          run,
          "The worker's heartbeat doesn't list the claimed run: the claim response never reached it."
        );
      }
    });
  }

  // Without images there is nothing to report. A container worker that doesn't
  // either is still starting: what is known of it stays.
  const noImages = settings.value.runtime === "local" && report.status?.state === "ready" ? [] : null;
  // The built-in worker is a part of the server.
  const update = workerId === BUILT_IN_WORKER ? undefined : await syncWorkerUpdate(workerId, report);
  const deleteCopies = report.sessionData && (await copiesToDelete(workerId, report.isolation, report.sessionData, settings.value));
  return {
    destroy,
    installId: await installId(),
    workerId,
    settings: { revision: settings.revision, value: settings.value },
    images: await syncWorkerImages(caller, report.images ?? noImages),
    ...(report.sessionData && {
      sessionData: await answerSessionData(workerId, report.isolation, report.sessionData, settings.value.sessionData),
    }),
    ...(deleteCopies?.length && { deleteCopies }),
    ...(update && { update }),
  };
}

/**
 * Whether the worker held this attempt of the run. A run that went back in the
 * queue names no worker any more, but its `requeued` issue does.
 */
async function heldAttempt(tx: Tx, run: RunRow, workerId: string, attempt: number): Promise<boolean> {
  if (run.workerId === workerId && run.dispatchAttempts === attempt) return true;
  const [issue] = await tx
    .select({ id: runIssues.id })
    .from(runIssues)
    .where(and(eq(runIssues.runId, run.id), eq(runIssues.workerId, workerId), eq(runIssues.attempt, attempt)))
    .limit(1);
  return !!issue;
}

/**
 * `POST /api/worker/sandboxes/:runId/exited`: the provider couldn't create a
 * sandbox, or the sandbox has stopped. A process that another one took over
 * may still report its own: the attempt says which claim it is about.
 */
export async function sandboxExited(
  identity: WorkerCredential,
  runId: string,
  exit: ExitReport
): Promise<void> {
  if (isDiscoveryId(runId)) {
    await discoverySandboxExited(identity.workerId, runId, exit);
    return;
  }
  await db().transaction(async (tx) => {
    await assertNotRevoked(tx, identity);
    const run = await lockRun(tx, runId);
    if (!run) return;
    if (
      !isActive(run.status) ||
      run.workerId !== identity.workerId ||
      run.dispatchAttempts !== exit.attempt
    ) {
      // Too late to change the run, but often the explanation of how it
      // ended ("stopped responding", then the VM's exit): keep it.
      if (exitedBadly(exit) && (await heldAttempt(tx, run, identity.workerId, exit.attempt))) {
        await recordRunIssue(tx, {
          runId: run.id,
          sessionId: run.sessionId,
          attempt: exit.attempt,
          workerId: identity.workerId,
          source: "worker",
          kind: exit.stage === "create" ? "sandbox_create_failed" : "sandbox_exited",
          message: `After the attempt had ended: ${exit.reason ?? "the sandbox stopped."}`,
          details: { ...exitDetails(exit), runStatus: run.status, runAttempt: run.dispatchAttempts },
        });
      }
      return;
    }

    if (exit.stage === "create") {
      if (run.dispatchAttempts < MAX_DISPATCH_ATTEMPTS) {
        await requeueRunInTx(tx, run, {
          reason: `The sandbox couldn't be created: ${exit.reason ?? "no reason given"}`,
          source: "worker",
          details: exitDetails(exit),
        });
      } else {
        const reason = exit.reason ? `: ${exit.reason}` : ".";
        await finishRun(tx, run, "failed", `The sandbox couldn't be created${reason}`, {
          kind: "sandbox_create_failed",
          source: "worker",
          details: exitDetails(exit),
        });
      }
      return;
    }

    if (run.cancelRequested) {
      await finishRun(tx, run, "cancelled");
      return;
    }
    // Somebody stopped the worker, and it ended its runs: not a crash.
    if (exit.reason === WORKER_SHUT_DOWN) {
      const builtIn = identity.workerId === BUILT_IN_WORKER;
      await finishRun(
        tx,
        run,
        "failed",
        builtIn ? serverStoppedReason() : "The worker shut down while this run was working.",
        { kind: builtIn ? SERVER_STOPPED_ISSUE : "sandbox_exited", source: "worker", details: exitDetails(exit) }
      );
      return;
    }
    const reason = exit.reason ? `: ${exit.reason}` : ".";
    await finishRun(tx, run, "failed", `The runner stopped unexpectedly${reason}`, {
      kind: "sandbox_exited",
      source: "worker",
      details: exitDetails(exit),
    });
  });
}

/**
 * Requeue runs whose worker went offline before the runner attached. Attached
 * runs are left alone: their runners talk to the backend themselves.
 */
export async function sweepLostWorkers() {
  const stale = await db()
    .select({ id: runs.id })
    .from(runs)
    .leftJoin(workers, eq(workers.id, runs.workerId))
    .where(
      and(
        inArray(runs.status, ACTIVE_RUN_STATUSES),
        eq(runs.attached, false),
        sql`${runs.workerId} is not null`,
        sql`(${workers.id} is null or ${workers.lastSeenAt} < ${ago(WORKER_LEASE_MS)})`
      )
    )
    .limit(100);

  for (const { id } of stale) {
    await db().transaction(async (tx) => {
      const [run] = await tx
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.id, id),
            inArray(runs.status, ACTIVE_RUN_STATUSES),
            eq(runs.attached, false),
            sql`${runs.workerId} is not null`
          )
        );
      if (!run) return;
      if (run.cancelRequested) await finishRun(tx, run, "cancelled");
      else {
        await requeueOrFail(
          tx,
          run,
          "The worker holding the claim went offline before its runner attached."
        );
      }
    });
  }
}

/** Requeue a locked run unless it used up its attempts. `why` is kept as its run issue. */
async function requeueOrFail(tx: Tx, run: RunRow, why: string) {
  if (run.dispatchAttempts < MAX_DISPATCH_ATTEMPTS) {
    await requeueRunInTx(tx, run, { reason: why });
    return;
  }
  await finishRun(tx, run, "failed", "The sandbox didn't start.", {
    kind: "sandbox_not_started",
    details: { why },
  });
}

/**
 * `POST /api/worker/sandboxes/:runId/issues`: something a worker noticed
 * about one of its sandboxes, e.g. the console of one the backend gave up on.
 * Kept as a run issue whatever state the run is in; never changes the run.
 */
export async function sandboxIssue(
  identity: WorkerCredential,
  runId: string,
  report: Omit<SandboxIssueReport, "instanceId">
): Promise<void> {
  // Model checks aren't runs.
  if (isDiscoveryId(runId)) return;
  const run = await db().transaction(async (tx) => {
    await assertNotRevoked(tx, identity);
    const found = await lockRun(tx, runId);
    return found && (await heldAttempt(tx, found, identity.workerId, report.attempt)) ? found : null;
  });
  if (!run) return;
  // A sandbox destroyed after its run ended well (the heartbeat beat the
  // runner's own exit) is housekeeping, not an issue.
  if (
    report.kind === "sandbox_destroyed" &&
    run.dispatchAttempts === report.attempt &&
    (run.status === "completed" || run.status === "cancelled")
  ) {
    return;
  }
  await recordReportedIssue(
    run,
    "worker",
    { kind: report.kind, message: report.message, details: report.details },
    { attempt: report.attempt, workerId: identity.workerId }
  );
}

/** Lock an unattached run held by `workerId`, if it still is. */
async function lockLostClaim(
  tx: Tx,
  runId: string,
  workerId: string
): Promise<RunRow | null> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.workerId, workerId),
        eq(runs.attached, false),
        inArray(runs.status, ACTIVE_RUN_STATUSES),
        lt(runs.claimedAt, ago(CLAIM_ACK_MS))
      )
    );
  return run ?? null;
}
