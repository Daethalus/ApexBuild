// Run issues: a durable record of everything that went
// wrong around a run, so a run that "stopped responding" can be investigated
// afterwards instead of guessed at. The backend records what it decides (a
// failure, a requeue, an expired lease) with the run's last known state;
// workers and runners report what only they saw (a sandbox's console, a lost
// backend).
//
// Every issue is also one `[run-issue] {...}` line on the server's stderr, so
// the platform's logs have it even if the database row can't be written.
// Recording never fails the caller: inside a transaction it runs in a
// savepoint, and an error is logged and swallowed.
import { and, asc, desc, eq, inArray, lt, ne, sql, type SQL } from "drizzle-orm";

import {
  MAX_REPORTED_ISSUES_PER_RUN,
  MAX_RUN_ISSUE_DETAILS_BYTES,
  MAX_RUN_ISSUE_MESSAGE_CHARS,
  MAX_RUN_ISSUE_OUTPUT_CHARS,
  type RunIssue,
  type RunIssueReport,
  type RunIssueSource,
  type RunnerHealth,
} from "@apex/protocol/run-issues";

import { ago, db, type Tx } from "./db/index.ts";
import { runIssues, type RunIssueRow, type RunRow, runs, sessions, workers } from "./db/schema.ts";
import { loadRunEnvValues, loadWorkspaceEnvValues } from "./env-vars-store.ts";
import { redactSecrets, redactSecretsIn } from "./secrets.ts";

/** How long issues are kept: `APEX_RUN_ISSUE_RETENTION_DAYS`, default 30. */
export const RUN_ISSUE_RETENTION_DAYS = (() => {
  const value = Number(process.env.APEX_RUN_ISSUE_RETENTION_DAYS);
  return Number.isFinite(value) && value > 0 ? value : 30;
})();
const PRUNE_INTERVAL_MS = 60 * 60_000;
const PRUNE_LIMIT = 5_000;
/** The output tail a log line carries; the database row keeps all of it. */
const LOG_OUTPUT_CHARS = 2_000;
/** A reported kind: short snake_case, so a newer reporter can add kinds. */
const KIND = /^[a-z][a-z0-9_]{0,63}$/;

export type NewRunIssue = {
  runId: string;
  source: RunIssueSource;
  kind: string;
  message: string;
  details?: Record<string, unknown>;
  /** Filled from the run's session when left out. */
  sessionId?: string | null;
  workspaceId?: string | null;
  attempt?: number | null;
  workerId?: string | null;
};

/**
 * Record one issue: a row in `run_issues` and a log line. `tx` keeps it in
 * the caller's transaction (in a savepoint, so a failed insert can't abort
 * it); `null` writes on its own connection.
 */
export async function recordRunIssue(tx: Tx | null, issue: NewRunIssue): Promise<void> {
  try {
    const conn = tx ?? db();
    let { sessionId, workspaceId } = issue;
    const [row] = await conn
      .select({ run: runs, workspaceId: sessions.workspaceId })
      .from(runs)
      .leftJoin(sessions, eq(sessions.id, runs.sessionId))
      .where(eq(runs.id, issue.runId));
    sessionId ??= row?.run.sessionId ?? null;
    workspaceId ??= row?.workspaceId ?? null;
    // Mask the workspace's environment variable values in an issue's message
    // and details (sandbox console output can print the environment).
    const envValues = row?.run
      ? await loadRunEnvValues(conn, row.run, workspaceId)
      : workspaceId
        ? await loadWorkspaceEnvValues(conn, workspaceId)
        : {};
    const message =
      redactSecrets(oneLine(issue.message, MAX_RUN_ISSUE_MESSAGE_CHARS), envValues) || "(no message)";
    const details = boundDetails(redactSecretsIn(issue.details ?? {}, envValues));
    const entry = {
      ...issue,
      sessionId: sessionId ?? null,
      workspaceId: workspaceId ?? null,
      message,
      details,
    };
    logIssue(entry);
    const write = async (writeConn: Tx) => {
      await writeConn.insert(runIssues).values({
        runId: issue.runId,
        sessionId: entry.sessionId,
        workspaceId: entry.workspaceId,
        attempt: issue.attempt ?? null,
        workerId: issue.workerId ?? null,
        source: issue.source,
        kind: issue.kind,
        message,
        details,
      });
    };
    if (tx) await tx.transaction(write);
    else await db().transaction(write);
  } catch (err) {
    console.error(
      `[run-issue] Couldn't store the issue for ${issue.runId}:`,
      err instanceof Error ? err.message : err
    );
  }
}

/** One line on stderr, JSON, the output tail shortened. */
function logIssue(issue: NewRunIssue & { details: Record<string, unknown> }) {
  const { details, ...rest } = issue;
  const output = typeof details.output === "string" ? details.output : undefined;
  const line = {
    ...rest,
    details: output ? { ...details, output: tail(output, LOG_OUTPUT_CHARS) } : details,
  };
  try {
    console.error("[run-issue]", JSON.stringify(line));
  } catch {
    console.error("[run-issue]", issue.runId, issue.kind, issue.message);
  }
}

/**
 * What the backend knows about a run when something goes wrong with it: its
 * lease and last contact, where it ran, the runner's last health and the
 * worker's last heartbeat. The basis of every backend issue's details.
 */
export async function runIssueContext(tx: Tx, run: RunRow): Promise<Record<string, unknown>> {
  const now = Date.now();
  const ago = (date: Date | null | undefined) =>
    date ? Math.round((now - date.getTime()) / 100) / 10 : null;
  const context: Record<string, unknown> = {
    runStatus: run.status,
    trigger: run.trigger,
    attempt: run.dispatchAttempts,
    attached: run.attached,
    cancelRequested: run.cancelRequested,
    workerId: run.workerId,
    sandboxId: run.sandboxId,
    isolation: run.isolation,
    imageVersionId: run.imageVersionId,
    lastSeq: run.workerSeq,
    createdAt: run.createdAt.toISOString(),
    runAgeS: ago(run.createdAt),
    claimedAt: run.claimedAt?.toISOString() ?? null,
    lastContactAt: run.lastContactAt?.toISOString() ?? null,
    /** Seconds since a runner request last reached the backend. */
    silentForS: ago(run.lastContactAt),
    sandboxSeenAt: run.sandboxSeenAt?.toISOString() ?? null,
    /** Seconds since the worker's heartbeat last listed this run's sandbox. */
    sandboxSeenAgoS: ago(run.sandboxSeenAt),
    leaseExpiresAt: run.leaseExpiresAt.toISOString(),
    runnerHealth: run.runnerHealth ?? null,
    runnerHealthAgoS: run.runnerHealth?.at ? ago(new Date(run.runnerHealth.at)) : null,
  };
  if (run.workerId) {
    const [worker] = await tx.select().from(workers).where(eq(workers.id, run.workerId));
    context.worker = worker
      ? {
          instanceId: worker.instanceId,
          provider: worker.provider,
          isolation: worker.isolation,
          build: worker.build,
          slots: worker.slots,
          active: worker.active,
          draining: worker.draining,
          drainRequested: worker.drainRequested,
          startedAt: worker.startedAt.toISOString(),
          lastSeenAt: worker.lastSeenAt.toISOString(),
          lastSeenAgoS: ago(worker.lastSeenAt),
        }
      : null;
  }
  return context;
}

/**
 * A best guess at why a running run's lease ran out, from what the backend
 * saw last. It is a hint for whoever investigates, not a verdict: the
 * worker's `sandbox_destroyed` issue that follows carries the console.
 */
export function leaseExpiryHint(
  run: Pick<RunRow, "sandboxSeenAt" | "runnerHealth">,
  worker: { lastSeenAt: Date } | null,
  workerLeaseMs: number,
  now = Date.now()
): string {
  const health = run.runnerHealth;
  const memoryLow =
    health &&
    ((health.memAvailableMiB !== undefined &&
      health.memTotalMiB !== undefined &&
      health.memAvailableMiB < Math.max(200, health.memTotalMiB * 0.05)) ||
      (health.cgroupMemMiB !== undefined &&
        health.cgroupMemMaxMiB !== undefined &&
        health.cgroupMemMiB > health.cgroupMemMaxMiB * 0.95) ||
      (health.memPressure10 !== undefined && health.memPressure10 > 50));
  const memoryNote = memoryLow
    ? " Its last health report showed the sandbox nearly out of memory, so it was likely thrashing or OOM-killed."
    : "";
  if (!worker || now - worker.lastSeenAt.getTime() > workerLeaseMs) {
    return `The worker went silent too: the worker or its host went away.${memoryNote}`;
  }
  const seen = run.sandboxSeenAt ? now - run.sandboxSeenAt.getTime() : null;
  if (seen !== null && seen <= workerLeaseMs) {
    return (
      "The worker is up and still had the sandbox: the runner hung (CPU or memory starved, " +
      `a blocked event loop) or lost its network to the backend.${memoryNote}`
    );
  }
  return (
    "The worker is up but no longer listed the sandbox: it stopped without the worker " +
    `noticing an exit.${memoryNote}`
  );
}

/**
 * Record an issue a worker or runner reported, unless the run already sent
 * `MAX_REPORTED_ISSUES_PER_RUN`. Returns false for a run that doesn't exist.
 */
export async function recordReportedIssue(
  run: Pick<RunRow, "id" | "sessionId" | "dispatchAttempts" | "workerId">,
  source: "worker" | "runner",
  report: RunIssueReport,
  extra: { attempt?: number; workerId?: string } = {}
): Promise<void> {
  const [count] = await db()
    .select({ n: sql<number>`count(*)` })
    .from(runIssues)
    .where(and(eq(runIssues.runId, run.id), ne(runIssues.source, "backend")));
  if ((count?.n ?? 0) >= MAX_REPORTED_ISSUES_PER_RUN) {
    console.error(
      `[run-issue] ${run.id} reported more than ${MAX_REPORTED_ISSUES_PER_RUN} issues; ` +
        `dropping ${source} ${report.kind}: ${oneLine(report.message, 200)}`
    );
    return;
  }
  await recordRunIssue(null, {
    runId: run.id,
    sessionId: run.sessionId,
    source,
    kind: report.kind,
    message: report.message,
    details: report.details ?? {},
    attempt: extra.attempt ?? run.dispatchAttempts,
    workerId: extra.workerId ?? run.workerId,
  });
}

/** Checks a reported issue's body. Unknown keys are ignored. */
export function parseRunIssueReport(raw: unknown): RunIssueReport | null {
  if (!isObject(raw)) return null;
  if (typeof raw.kind !== "string" || !KIND.test(raw.kind)) return null;
  if (typeof raw.message !== "string" || !raw.message.trim()) return null;
  if (raw.details !== undefined && !isObject(raw.details)) return null;
  return {
    kind: raw.kind,
    message: raw.message,
    ...(raw.details !== undefined && { details: raw.details as Record<string, unknown> }),
  };
}

/** Checks a runner's health snapshot; anything malformed is dropped, never fatal. */
export function parseRunnerHealth(raw: unknown): RunnerHealth | null {
  if (!isObject(raw) || typeof raw.at !== "string" || raw.at.length > 40) return null;
  if (!Number.isFinite(Date.parse(raw.at))) return null;
  const health: RunnerHealth = { at: raw.at };
  for (const key of HEALTH_NUMBERS) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      (health as Record<string, unknown>)[key] = Math.round(value * 100) / 100;
    }
  }
  return health;
}

const HEALTH_NUMBERS = [
  "uptimeS",
  "rssMiB",
  "heapUsedMiB",
  "memTotalMiB",
  "memAvailableMiB",
  "swapFreeMiB",
  "cgroupMemMiB",
  "cgroupMemMaxMiB",
  "oomKills",
  "load1",
  "cpus",
  "memPressure10",
  "eventLoopMaxMs",
  "diskFreeMiB",
] as const satisfies readonly (keyof RunnerHealth)[];

export type RunIssueFilter = {
  runId?: string;
  sessionId?: string;
  workspaceId?: string;
  kind?: string;
  /** Only issues older than this (for paging back). */
  before?: Date;
  limit?: number;
};

/** Issues matching `filter`, newest first. */
export async function listRunIssues(filter: RunIssueFilter, tx?: Tx): Promise<RunIssue[]> {
  const where: SQL[] = [];
  if (filter.runId) where.push(eq(runIssues.runId, filter.runId));
  if (filter.sessionId) where.push(eq(runIssues.sessionId, filter.sessionId));
  if (filter.workspaceId) where.push(eq(runIssues.workspaceId, filter.workspaceId));
  if (filter.kind) where.push(eq(runIssues.kind, filter.kind));
  if (filter.before) where.push(lt(runIssues.createdAt, filter.before));
  const rows = await (tx ?? db())
    .select()
    .from(runIssues)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(runIssues.createdAt))
    .limit(Math.min(Math.max(filter.limit ?? 50, 1), 500));
  return rows.map(toRunIssue);
}

export function toRunIssue(row: RunIssueRow): RunIssue {
  return {
    id: row.id,
    runId: row.runId,
    sessionId: row.sessionId,
    attempt: row.attempt,
    source: row.source,
    kind: row.kind,
    message: row.message,
    details: row.details,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Delete issues past the retention, at most hourly per process. */
export async function pruneRunIssues(now = Date.now()): Promise<number> {
  const g = globalThis as unknown as { __apexRunIssuesPrunedAt?: number };
  if (g.__apexRunIssuesPrunedAt && now - g.__apexRunIssuesPrunedAt < PRUNE_INTERVAL_MS) return 0;
  g.__apexRunIssuesPrunedAt = now;
  const cutoff = new Date(now - RUN_ISSUE_RETENTION_DAYS * 86_400_000);
  const stale = db()
    .select({ id: runIssues.id })
    .from(runIssues)
    .where(lt(runIssues.createdAt, cutoff))
    .orderBy(asc(runIssues.createdAt))
    .limit(PRUNE_LIMIT);
  const deleted = await db()
    .delete(runIssues)
    .where(inArray(runIssues.id, stale))
    .returning({ id: runIssues.id });
  if (deleted.length) console.log(`[run-issue] Deleted ${deleted.length} issue(s) past retention.`);
  return deleted.length;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function oneLine(text: string, max: number): string {
  const line = text.replaceAll("\0", "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The last `max` characters, marked when cut. */
export function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-(max - 1))}` : text;
}

/**
 * `details` within `MAX_RUN_ISSUE_DETAILS_BYTES`: NULs stripped (Postgres
 * jsonb can't hold them), `output` cut to its limit, then the largest values
 * replaced until it fits.
 */
export function boundDetails(details: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown>;
  try {
    out = JSON.parse(JSON.stringify(details).replaceAll("\\u0000", "")) as Record<string, unknown>;
  } catch {
    return { unserializable: true };
  }
  if (typeof out.output === "string") out.output = tail(out.output, MAX_RUN_ISSUE_OUTPUT_CHARS);
  const size = () => Buffer.byteLength(JSON.stringify(out));
  while (size() > MAX_RUN_ISSUE_DETAILS_BYTES) {
    const [largest] = Object.entries(out)
      .map(([key, value]) => [key, Buffer.byteLength(JSON.stringify(value) ?? "")] as const)
      .sort((a, b) => b[1] - a[1]);
    if (!largest || largest[1] <= 32) break;
    const value = out[largest[0]];
    out[largest[0]] =
      typeof value === "string"
        ? tail(value, Math.floor(value.length / 2))
        : `(dropped: ${largest[1]} bytes)`;
  }
  return out;
}
