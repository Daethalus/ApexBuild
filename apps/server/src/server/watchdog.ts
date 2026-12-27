// The workspace watchdog: every
// `APEX_WATCHDOG_INTERVAL_MS` it reads what went wrong in the last 24 hours —
// run issues grouped by run, and failed runs with no issue at all — and turns
// each problem into one escalation, plus an inbox item for the person who
// should look at it (the session's owner, or every admin of the workspace when
// the session has no owner).
//
// One problem, one alert:
// - A run is one problem however many issues it left (a runner that loses the
//   backend leaves three). `escalation_runs` says which escalation has it.
// - Runs lost to the same cause on the same worker are one problem too: they
//   join the open escalation (`group_key`) without another inbox item.
// - An outage the runner recovered from is no problem at all: it stays in the
//   run's issues and is never escalated (`RECOVERED_ISSUE_KINDS`).
//
// Sweeps can overlap, also between backend instances: an advisory lock per
// group makes them take turns, and `(source, source_key)` stays unique. A
// resolved or dismissed escalation keeps its runs quiet for
// `ESCALATION_COOLDOWN_MS`; a problem that comes back after that reopens the
// same row, which is how `docs/directors.md` §8 words the cooldown.
//
// Nothing here throws into the interval: a failed sweep is logged, the timer
// keeps ticking, and the next one tries again.
import { and, desc, eq, gt, gte, inArray, isNotNull, notExists, notInArray, or, sql } from "drizzle-orm";

import type { Escalation, EscalationSeverity, EscalationSource } from "@apex/protocol/director";

import { isWorkspaceAdmin, type WorkspaceRole } from "../lib/workspaces/types.ts";

import { ago, db, type Tx } from "./db/index.ts";
import {
  escalationRuns,
  escalations,
  type EscalationRow,
  runIssues,
  runs,
  sessions,
  workspaceMembers,
  workspaces,
} from "./db/schema.ts";
import {
  ESCALATION_COOLDOWN_MS,
  escalationBrief,
  escalationsForKeys,
  recordEscalation,
  reopenEscalation,
} from "./escalations-store.ts";
import { createInboxItemInTx } from "./inbox-store.ts";
import { handOffEscalation } from "./escalation-handoff.ts";
import {
  byTelling,
  CRITICAL_ISSUE_KINDS,
  RECOVERED_ISSUE_KINDS,
  type WorkerCause,
  workerCause,
} from "./watchdog-kinds.ts";
import { compareWorkers } from "./worker-comparison.ts";

export { CRITICAL_ISSUE_KINDS };

const DEFAULT_INTERVAL_MS = 60_000;
/** A sweep more often than this is never worth it: the window is 24 hours. */
const MIN_INTERVAL_MS = 10_000;
/** How far back a sweep looks for problems. */
export const WATCHDOG_WINDOW_MS = 24 * 60 * 60_000;
const WINDOW_SECONDS = WATCHDOG_WINDOW_MS / 1_000;
/** At most this many problems per sweep, newest first; the rest waits a tick. */
const MAX_CANDIDATES = 200;
/** A run leaves a few kinds of issue; read enough rows for all of them. */
const MAX_ISSUE_GROUPS = MAX_CANDIDATES * 5;
/** A run joins its group's open escalation while that one is this recent. */
const GROUP_OPEN_MS = 6 * 60 * 60_000;
/**
 * And stays quiet this long after the group's escalation was closed: a
 * director resolves one within minutes, while the same outage is still losing
 * runs. A failure after that is a new problem.
 */
const GROUP_QUIET_MS = 60 * 60_000;
/** At most this many runs are listed in a group's text. */
const MAX_LISTED_RUNS = 8;
/** At most this many critical escalations start a director run per sweep. */
const MAX_HANDOFFS_PER_SWEEP = 3;
/**
 * Whether a critical escalation starts a director session. On by default;
 * `APEX_WATCHDOG_DIRECTOR_HANDOFF=0` leaves every escalation in the inbox and
 * the landing page (tests use it, and an operator may not want automatic
 * director runs).
 */
const DIRECTOR_HANDOFF_ENABLED = process.env.APEX_WATCHDOG_DIRECTOR_HANDOFF !== "0";
const MAX_TITLE_CHARS = 200;
const MAX_PREVIEW_CHARS = 160;
const MAX_BODY_CHARS = 2_000;

/** The sweeper's period: `APEX_WATCHDOG_INTERVAL_MS`, default 60 s, never under 10 s. */
export const WATCHDOG_INTERVAL_MS = (() => {
  const value = Number(process.env.APEX_WATCHDOG_INTERVAL_MS);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_INTERVAL_MS;
  return Math.max(Math.floor(value), MIN_INTERVAL_MS);
})();

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
const firstLine = (text: string) => clip(text.replace(/\s+/g, " ").trim(), MAX_PREVIEW_CHARS);

/** How a kind reads in an escalation title; unknown kinds are humanized. */
const KIND_LABELS: Record<string, string> = {
  backend_lost: "The runner lost the backend",
  backend_unreachable: "The backend was unreachable",
  cancel_unacknowledged: "A cancel wasn't confirmed",
  fatal: "The runner crashed",
  lease_expired: "The runner stopped responding",
  oom_kill: "The sandbox ran out of memory",
  queue_expired: "The run waited too long for a worker",
  requeued: "An attempt went back in the queue",
  run_closed: "The backend closed the run",
  run_failed: "The run failed",
  runner_reported_failure: "The run failed in the runner",
  runner_signaled: "The runner was killed",
  runner_stopped: "The runner stopped",
  runtime_failed: "A runtime failed",
  sandbox_create_failed: "The sandbox couldn't be created",
  sandbox_destroyed: "The sandbox was destroyed",
  sandbox_exited: "The sandbox stopped",
  sandbox_not_started: "The sandbox never started",
};

const kindLabel = (kind: string) =>
  KIND_LABELS[kind] ?? `${kind.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())}`;

/** One problem the watchdog found: a run, with everything that went wrong around it. */
type Candidate = {
  source: EscalationSource;
  /** `<run id>:<issue kind>` for a run issue, `<run id>:failed` for a failed run. */
  sourceKey: string;
  runId: string;
  workspaceId: string;
  sessionId: string | null;
  workerId: string | null;
  severity: EscalationSeverity;
  /** The run issue kind that says most; null for a failed run with no issue. */
  kind: string | null;
  /** Every kind the run left, that one first. */
  kinds: string[];
  message: string;
  /** How many issues the run holds (0 for a failed run with no issue). */
  issues: number;
  firstAt: string;
  lastAt: string;
};

/** What a sweep did, for the tests and the log line. */
export type WatchdogSweepResult = {
  /** Problems that became a new escalation. */
  escalated: number;
  /** Escalations a resurfaced problem reopened after its cooldown. */
  reopened: number;
  /** Runs added to their group's escalation, without another inbox item. */
  joined: number;
  /** Escalations that went from warning to critical, without another inbox item. */
  raised: number;
  /** Inbox items written (one per person per new escalation). */
  notified: number;
};

/** Runs that are one problem: the same worker, cause and audience, or a single run. */
type Unit = { groupKey: string | null; candidates: Candidate[] };

/**
 * Run one sweep now. Exported for the tests and for a manual run; the
 * interval in `startWatchdog` calls it. Safe to run concurrently.
 */
export async function sweepWatchdog(): Promise<WatchdogSweepResult> {
  const result: WatchdogSweepResult = {
    escalated: 0,
    reopened: 0,
    joined: 0,
    raised: 0,
    notified: 0,
  };
  const candidates = [...(await recentRunProblems()), ...(await failedRunsWithoutIssues())];
  if (!candidates.length) return result;

  // What still needs work: runs no escalation covers, runs that turned out
  // worse than their escalation says, and problems that came back after their
  // escalation was closed and cooled down. The rest is already in the queue.
  const covering = await coveringEscalations(candidates);
  const fresh: Candidate[] = [];
  const known: { candidate: Candidate; row: EscalationRow; change: "raise" | "reopen" }[] = [];
  for (const candidate of candidates) {
    const row = covering.get(candidate.runId);
    if (!row) {
      fresh.push(candidate);
    } else if (row.status === "open" || row.status === "in_progress") {
      if (candidate.severity === "critical" && row.severity === "warning") {
        known.push({ candidate, row, change: "raise" });
      }
    } else if (Date.parse(candidate.lastAt) - row.updatedAt.getTime() > ESCALATION_COOLDOWN_MS) {
      known.push({ candidate, row, change: "reopen" });
    }
  }
  if (!fresh.length && !known.length) return result;

  const contexts = await loadContexts([...fresh, ...known.map(({ candidate }) => candidate)]);
  let handedOff = 0;
  // A critical problem gets a director session, not just an inbox item: the
  // user's director is the one who can retry the run or escalate it to the
  // user. Warnings wait in the inbox and the landing page.
  const handOff = async (context: WorkspaceContext, row: EscalationRow, userId: string) => {
    if (!DIRECTOR_HANDOFF_ENABLED || row.severity !== "critical") return;
    if (handedOff >= MAX_HANDOFFS_PER_SWEEP) return;
    if (await handOffCritical(context.workspace, row, userId)) handedOff += 1;
  };

  for (const { candidate, row, change } of known) {
    const context = contexts.get(candidate.workspaceId);
    const recipients = context ? recipientsFor(context, candidate.sessionId) : [];
    if (!context || !recipients.length) continue;
    try {
      const updated =
        change === "raise"
          ? await raise(candidate, row, context)
          : await reopen(candidate, row, context, recipients);
      if (!updated) continue;
      if (change === "reopen") {
        result.reopened += 1;
        result.notified += recipients.length;
      } else {
        result.raised += 1;
      }
      await handOff(context, updated, recipients[0]!);
    } catch (err) {
      logFailure(candidate, err);
    }
  }

  for (const unit of unitsOf(fresh, contexts)) {
    const first = unit.candidates[0]!;
    const context = contexts.get(first.workspaceId)!;
    const recipients = recipientsFor(context, first.sessionId);
    try {
      const written = await escalate(unit, context, recipients);
      if (!written) continue;
      if (written.isNew) {
        result.escalated += 1;
        result.notified += recipients.length;
      }
      result.joined += written.joined;
      if (written.raised) result.raised += 1;
      if (written.isNew || written.raised) await handOff(context, written.row, recipients[0]!);
    } catch (err) {
      logFailure(first, err);
    }
  }
  return result;
}

/** One bad row must not stop the sweep; the next tick tries again. */
function logFailure(candidate: Candidate, err: unknown) {
  console.error(
    `[watchdog] Couldn't escalate ${candidate.source}/${candidate.sourceKey}:`,
    err instanceof Error ? err.message : err
  );
}

const rowKey = (source: string, sourceKey: string) => `${source}\u0000${sourceKey}`;

/**
 * The escalation that covers each run. Rows from before `escalation_runs`
 * covered one kind of a run each and are found by their key. A critical one
 * wins even when it is closed: the run was already escalated as lost, so a
 * warning left open beside it must not be raised as if that were news. Between
 * equals an open one wins.
 */
async function coveringEscalations(candidates: Candidate[]): Promise<Map<string, EscalationRow>> {
  const covering = new Map<string, EscalationRow>();
  const keys = candidates.flatMap((candidate) => [
    ...candidate.kinds.map((kind) => ({
      runId: candidate.runId,
      source: "run_issue" as const,
      sourceKey: `${candidate.runId}:${kind}`,
    })),
    {
      runId: candidate.runId,
      source: "failed_run" as const,
      sourceKey: `${candidate.runId}:failed`,
    },
  ]);
  const byKey = new Map(
    (await escalationsForKeys(keys)).map((row) => [rowKey(row.source, row.sourceKey), row])
  );
  const weight = (row: EscalationRow) =>
    (row.severity === "critical" ? 2 : 0) +
    (row.status === "open" || row.status === "in_progress" ? 1 : 0);
  for (const { runId, source, sourceKey } of keys) {
    const row = byKey.get(rowKey(source, sourceKey));
    const current = covering.get(runId);
    if (row && (!current || weight(row) > weight(current))) covering.set(runId, row);
  }
  const covered = await db()
    .select({ runId: escalationRuns.runId, row: escalations })
    .from(escalationRuns)
    .innerJoin(escalations, eq(escalations.id, escalationRuns.escalationId))
    .where(inArray(escalationRuns.runId, candidates.map((candidate) => candidate.runId)));
  for (const { runId, row } of covered) covering.set(runId, row);
  return covering;
}

/** The runs of one sweep, oldest first, gathered into problems. */
function unitsOf(candidates: Candidate[], contexts: Map<string, WorkspaceContext>): Unit[] {
  const units = new Map<string, Unit>();
  const oldestFirst = [...candidates].sort((a, b) => Date.parse(a.lastAt) - Date.parse(b.lastAt));
  for (const candidate of oldestFirst) {
    const context = contexts.get(candidate.workspaceId);
    // The workspace (or its session) went away between the scans.
    if (!context) continue;
    // Nobody can open the workspace, or nobody is an admin and the session has
    // no owner: an escalation nobody could act on is noise, so skip it.
    if (!recipientsFor(context, candidate.sessionId).length) continue;
    const groupKey = groupKeyOf(candidate, context);
    const key = groupKey ? `${candidate.workspaceId}|${groupKey}` : candidate.runId;
    const unit = units.get(key);
    if (unit) unit.candidates.push(candidate);
    else units.set(key, { groupKey, candidates: [candidate] });
  }
  return [...units.values()];
}

/**
 * `<audience>|<cause>|<worker>`, or null for a run that stands alone. The
 * audience keeps one member's sessions out of another's escalation.
 */
function groupKeyOf(candidate: Candidate, context: WorkspaceContext): string | null {
  const cause = workerCause(candidate.kind);
  if (!cause || !candidate.workerId) return null;
  const audience = ownerOf(context, candidate.sessionId) ?? "admins";
  return `${audience}|${cause}|${candidate.workerId}`;
}

function parseGroupKey(groupKey: string): { cause: WorkerCause; workerId: string } {
  const [, cause, ...worker] = groupKey.split("|");
  return { cause: cause as WorkerCause, workerId: worker.join("|") };
}

/** One sweep at a time per problem, for the rest of `tx`. */
async function lockProblem(tx: Tx, workspaceId: string, key: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`watchdog:${workspaceId}:${key}`}, 0))`
  );
}

/** Write a unit's runs: into their group's escalation when it has one, else a new one. */
async function escalate(
  unit: Unit,
  context: WorkspaceContext,
  recipients: string[]
): Promise<{ row: EscalationRow; isNew: boolean; raised: boolean; joined: number } | null> {
  const workspaceId = context.workspace.id;
  return db().transaction(async (tx) => {
    await lockProblem(tx, workspaceId, unit.groupKey ?? unit.candidates[0]!.runId);
    // Another sweep may have had them while this one waited: it notified.
    const taken = new Set(
      (
        await tx
          .select({ runId: escalationRuns.runId })
          .from(escalationRuns)
          .where(inArray(escalationRuns.runId, unit.candidates.map((c) => c.runId)))
      ).map((row) => row.runId)
    );
    const candidates = unit.candidates.filter((candidate) => !taken.has(candidate.runId));
    const [first] = candidates;
    if (!first) return null;
    const critical = candidates.some((candidate) => candidate.severity === "critical");
    const sessionId = candidates.find((candidate) => candidate.sessionId)?.sessionId ?? null;

    const group = unit.groupKey ? await currentGroup(tx, workspaceId, unit.groupKey) : null;
    if (group) {
      await coverRuns(tx, group.id, candidates);
      // Closed a moment ago: the run is covered, and nobody hears about it.
      if (group.status === "resolved" || group.status === "dismissed") {
        return { row: group, isNew: false, raised: false, joined: candidates.length };
      }
      const raised = critical && group.severity === "warning";
      const severity: EscalationSeverity = critical ? "critical" : group.severity;
      const content = await describeEscalation(tx, group, severity, context);
      const [row] = await tx
        .update(escalations)
        .set({
          severity,
          ...content.stored,
          sessionId: group.sessionId ?? sessionId,
          updatedAt: new Date(),
        })
        .where(eq(escalations.id, group.id))
        .returning();
      return { row: row!, isNew: false, raised, joined: candidates.length };
    }

    const severity: EscalationSeverity = critical ? "critical" : "warning";
    const content =
      candidates.length === 1 || !unit.groupKey
        ? describe({ ...first, severity }, context)
        : describeGroup(candidates.map(toCovered), candidates.length, unit.groupKey, severity, context);
    const row = await recordEscalation(
      {
        workspaceId,
        source: first.source,
        sourceKey: first.sourceKey,
        groupKey: unit.groupKey,
        severity,
        title: content.title,
        body: content.body,
        sessionId,
      },
      tx
    );
    if (!row) return null;
    await coverRuns(tx, row.id, candidates);
    await notify(tx, context, recipients, content, sessionId);
    return { row, isNew: true, raised: false, joined: candidates.length - 1 };
  });
}

/** The escalation a new run of this group belongs to, if it is recent enough. */
async function currentGroup(
  tx: Tx,
  workspaceId: string,
  groupKey: string
): Promise<EscalationRow | null> {
  const since = (ms: number) => ago(ms);
  const [row] = await tx
    .select()
    .from(escalations)
    .where(
      and(
        eq(escalations.workspaceId, workspaceId),
        eq(escalations.groupKey, groupKey),
        or(
          and(
            inArray(escalations.status, ["open", "in_progress"]),
            gt(escalations.updatedAt, since(GROUP_OPEN_MS))
          ),
          and(
            inArray(escalations.status, ["resolved", "dismissed"]),
            gt(escalations.updatedAt, since(GROUP_QUIET_MS))
          )
        )
      )
    )
    .orderBy(desc(escalations.updatedAt))
    .limit(1);
  return row ?? null;
}

/** A run went from a hiccup to lost after it was escalated: say so, without a second alert. */
async function raise(
  candidate: Candidate,
  known: EscalationRow,
  context: WorkspaceContext
): Promise<EscalationRow | null> {
  return db().transaction(async (tx) => {
    await lockProblem(tx, known.workspaceId, known.groupKey ?? candidate.runId);
    await coverRuns(tx, known.id, [candidate]);
    const content = await describeEscalation(tx, known, "critical", context, candidate);
    const [row] = await tx
      .update(escalations)
      .set({ severity: "critical", ...content.stored, updatedAt: new Date() })
      .where(
        and(
          eq(escalations.id, known.id),
          eq(escalations.severity, "warning"),
          inArray(escalations.status, ["open", "in_progress"])
        )
      )
      .returning();
    return row ?? null;
  });
}

/** A closed problem came back after its cooldown: open the same row and notify again. */
async function reopen(
  candidate: Candidate,
  known: EscalationRow,
  context: WorkspaceContext,
  recipients: string[]
): Promise<EscalationRow | null> {
  return db().transaction(async (tx) => {
    const content = describe(candidate, context);
    // Null when another sweep, or another run of the group, got there first.
    const row = await reopenEscalation(
      known.id,
      {
        severity: candidate.severity,
        title: content.title,
        body: content.body,
        sessionId: candidate.sessionId,
      },
      tx
    );
    if (!row) return null;
    await coverRuns(tx, row.id, [candidate]);
    await notify(tx, context, recipients, content, candidate.sessionId);
    return row;
  });
}

/** Record that `escalationId` covers these runs, with what is known of each now. */
async function coverRuns(tx: Tx, escalationId: string, candidates: Candidate[]) {
  await tx
    .insert(escalationRuns)
    .values(candidates.map((candidate) => ({ ...toCovered(candidate), escalationId })))
    .onConflictDoUpdate({
      target: escalationRuns.runId,
      set: {
        kind: sql`excluded.kind`,
        message: sql`excluded.message`,
        at: sql`excluded.at`,
      },
    });
}

async function notify(
  tx: Tx,
  context: WorkspaceContext,
  recipients: string[],
  content: Content,
  sessionId: string | null
) {
  for (const userId of recipients) {
    await createInboxItemInTx(tx, context.workspace.id, userId, {
      kind: "failure",
      title: content.inboxTitle,
      sender: "Watchdog",
      preview: content.preview,
      body: content.body,
      sessionId,
    });
  }
}

/**
 * The runs of the last 24 hours that left an issue somebody should know about,
 * newest first: one candidate per run, told by its most telling kind. Issues
 * without a workspace (the row couldn't be attributed) are skipped: there is
 * nothing to escalate into.
 */
async function recentRunProblems(): Promise<Candidate[]> {
  const groups = await db()
    .select({
      runId: runIssues.runId,
      kind: runIssues.kind,
      workspaceId: sql<
        string | null
      >`(array_agg(${runIssues.workspaceId}) filter (where ${runIssues.workspaceId} is not null))[1]`,
      sessionId: sql<
        string | null
      >`(array_agg(${runIssues.sessionId}) filter (where ${runIssues.sessionId} is not null))[1]`,
      workerId: sql<
        string | null
      >`(array_agg(${runIssues.workerId} order by ${runIssues.createdAt} desc) filter (where ${runIssues.workerId} is not null))[1]`,
      message: sql<string>`(array_agg(${runIssues.message} order by ${runIssues.createdAt} desc))[1]`,
      issues: sql<number>`count(*)`,
      firstAt: sql<string>`to_json(min(${runIssues.createdAt})) #>> '{}'`,
      lastAt: sql<string>`to_json(max(${runIssues.createdAt})) #>> '{}'`,
    })
    .from(runIssues)
    .where(
      and(
        gte(runIssues.createdAt, sql`now() - make_interval(secs => ${WINDOW_SECONDS})`),
        isNotNull(runIssues.workspaceId),
        notInArray(runIssues.kind, [...RECOVERED_ISSUE_KINDS])
      )
    )
    .groupBy(runIssues.runId, runIssues.kind)
    .orderBy(desc(sql`max(${runIssues.createdAt})`))
    .limit(MAX_ISSUE_GROUPS);

  const byRun = new Map<string, typeof groups>();
  for (const group of groups) {
    const known = byRun.get(group.runId);
    if (known) known.push(group);
    else byRun.set(group.runId, [group]);
  }
  return [...byRun.values()].slice(0, MAX_CANDIDATES).flatMap((kinds): Candidate[] => {
    const sorted = [...kinds].sort((a, b) => byTelling(a.kind, b.kind));
    const telling = sorted[0]!;
    const workspaceId = sorted.find((group) => group.workspaceId)?.workspaceId;
    if (!workspaceId) return [];
    const oldestFirst = (a: string, b: string) => Date.parse(a) - Date.parse(b);
    return [{
      source: "run_issue",
      sourceKey: `${telling.runId}:${telling.kind}`,
      runId: telling.runId,
      workspaceId,
      sessionId: sorted.find((group) => group.sessionId)?.sessionId ?? null,
      workerId: sorted.find((group) => group.workerId)?.workerId ?? null,
      severity: sorted.some((group) => CRITICAL_ISSUE_KINDS.has(group.kind)) ? "critical" : "warning",
      kind: telling.kind,
      kinds: sorted.map((group) => group.kind),
      message: telling.message,
      issues: sorted.reduce((sum, group) => sum + group.issues, 0),
      firstAt: sorted.map((group) => group.firstAt).sort(oldestFirst)[0]!,
      lastAt: sorted.map((group) => group.lastAt).sort(oldestFirst).at(-1)!,
    }];
  });
}

/**
 * Failed runs of the last 24 hours that no candidate above covers: the safety
 * net for a failure recorded before issues existed, or one whose issue write
 * failed. An outage the run recovered from doesn't explain why it failed.
 */
async function failedRunsWithoutIssues(): Promise<Candidate[]> {
  const failed = await db()
    .select({
      runId: runs.id,
      error: runs.error,
      sessionId: runs.sessionId,
      workspaceId: sessions.workspaceId,
      workerId: runs.workerId,
      at: sql<string>`to_json(coalesce(${runs.finishedAt}, ${runs.createdAt})) #>> '{}'`,
    })
    .from(runs)
    .innerJoin(sessions, eq(sessions.id, runs.sessionId))
    .where(
      and(
        eq(runs.status, "failed"),
        sql`coalesce(${runs.finishedAt}, ${runs.createdAt}) > now() - make_interval(secs => ${WINDOW_SECONDS})`,
        notExists(
          db()
            .select({ one: sql`1` })
            .from(runIssues)
            .where(
              and(
                eq(runIssues.runId, runs.id),
                notInArray(runIssues.kind, [...RECOVERED_ISSUE_KINDS])
              )
            )
        )
      )
    )
    .orderBy(desc(sql`coalesce(${runs.finishedAt}, ${runs.createdAt})`))
    .limit(MAX_CANDIDATES);

  return failed.flatMap((run): Candidate[] =>
    run.workspaceId
      ? [{
          source: "failed_run",
          sourceKey: `${run.runId}:failed`,
          runId: run.runId,
          workspaceId: run.workspaceId,
          sessionId: run.sessionId,
          workerId: run.workerId,
          severity: "critical",
          kind: null,
          kinds: [],
          message: run.error?.trim() || "The run ended with a failure.",
          issues: 0,
          firstAt: run.at,
          lastAt: run.at,
        }]
      : []
  );
}

/** The workspace, its members and the session of every candidate in one sweep. */
type WorkspaceContext = {
  workspace: { id: string; name: string; slug: string };
  members: { userId: string; role: WorkspaceRole }[];
  sessions: Map<string, { title: string; userId: string | null }>;
};

async function loadContexts(
  candidates: Candidate[]
): Promise<Map<string, WorkspaceContext>> {
  const workspaceIds = [...new Set(candidates.map((candidate) => candidate.workspaceId))];
  const sessionIds = [
    ...new Set(
      candidates
        .map((candidate) => candidate.sessionId)
        .filter((id): id is string => typeof id === "string")
    ),
  ];
  const [workspaceRows, memberRows, sessionRows] = await Promise.all([
    db()
      .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
      .from(workspaces)
      .where(inArray(workspaces.id, workspaceIds)),
    db()
      .select({
        workspaceId: workspaceMembers.workspaceId,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .where(inArray(workspaceMembers.workspaceId, workspaceIds)),
    sessionIds.length
      ? db()
          .select({ id: sessions.id, title: sessions.title, userId: sessions.userId })
          .from(sessions)
          .where(inArray(sessions.id, sessionIds))
      : Promise.resolve([] as { id: string; title: string; userId: string | null }[]),
  ]);

  const contexts = new Map<string, WorkspaceContext>();
  for (const workspace of workspaceRows) {
    contexts.set(workspace.id, { workspace, members: [], sessions: new Map() });
  }
  for (const member of memberRows) {
    contexts
      .get(member.workspaceId)
      ?.members.push({ userId: member.userId, role: member.role });
  }
  // A session belongs to one workspace, so it is attributed through the
  // candidate that named it.
  const sessionById = new Map(sessionRows.map((session) => [session.id, session]));
  for (const candidate of candidates) {
    if (!candidate.sessionId) continue;
    const session = sessionById.get(candidate.sessionId);
    const context = contexts.get(candidate.workspaceId);
    if (session && context) {
      context.sessions.set(candidate.sessionId, { title: session.title, userId: session.userId });
    }
  }
  return contexts;
}

/** The session's owner, when it has one who can still open the workspace. */
function ownerOf(context: WorkspaceContext, sessionId: string | null): string | null {
  const owner = sessionId ? context.sessions.get(sessionId)?.userId ?? null : null;
  return owner !== null && context.members.some((m) => m.userId === owner) ? owner : null;
}

/**
 * Who hears about a problem in one workspace: the session's owner when the
 * session has one and they can still open the workspace, otherwise every
 * admin. Empty when there is nobody: no escalation is written then.
 */
function recipientsFor(context: WorkspaceContext, sessionId: string | null): string[] {
  const owner = ownerOf(context, sessionId);
  if (owner !== null) return [owner];
  return [
    ...new Set(
      context.members.filter((m) => isWorkspaceAdmin(m.role)).map((m) => m.userId)
    ),
  ];
}

/**
 * Queue a director session for a critical escalation. Best effort: the
 * escalation and its inbox item already exist, so a failure to start the
 * director (no runnable chain, no shared worker yet) is logged and the user
 * can still act on it from the landing page.
 */
async function handOffCritical(
  workspace: WorkspaceContext["workspace"],
  row: EscalationRow,
  userId: string
): Promise<boolean> {
  const escalation: Escalation = {
    id: row.id,
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
    source: row.source,
    severity: row.severity,
    title: row.title,
    body: row.body,
    status: row.status,
    directorSessionId: row.directorSessionId,
    sessionId: row.sessionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  try {
    const handoff = await handOffEscalation(userId, {
      escalationId: escalation.id,
      brief: escalationBrief(escalation, await compareWorkers(userId, row.updatedAt)),
      directorSessionId: escalation.directorSessionId,
    });
    return handoff !== null;
  } catch (err) {
    console.error(
      `[watchdog] Couldn't start a director session for ${row.source}/${row.sourceKey}:`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/** The escalation's title and body, and the inbox item's title, preview and body. */
type Content = { title: string; inboxTitle: string; preview: string; body: string };

/** What `escalation_runs` keeps of a run. */
type CoveredRun = {
  runId: string;
  sessionId: string | null;
  kind: string | null;
  message: string;
  at: Date;
};

const toCovered = (candidate: Candidate): CoveredRun => ({
  runId: candidate.runId,
  sessionId: candidate.sessionId,
  kind: candidate.kind,
  message: candidate.message,
  at: new Date(candidate.lastAt),
});

/** The text of an existing escalation, from every run it covers now. */
async function describeEscalation(
  tx: Tx,
  row: EscalationRow,
  severity: EscalationSeverity,
  context: WorkspaceContext,
  only?: Candidate
): Promise<{ stored: { title: string; body: string } }> {
  const [total] = await tx
    .select({ runs: sql<number>`count(*)` })
    .from(escalationRuns)
    .where(eq(escalationRuns.escalationId, row.id));
  const count = total?.runs ?? 0;
  if (only && (count < 2 || !row.groupKey)) {
    const { title, body } = describe({ ...only, severity }, context);
    return { stored: { title, body } };
  }
  if (!row.groupKey) return { stored: { title: row.title, body: row.body } };
  const covered = await tx
    .select()
    .from(escalationRuns)
    .where(eq(escalationRuns.escalationId, row.id))
    .orderBy(desc(escalationRuns.at))
    .limit(MAX_LISTED_RUNS);
  // Runs from earlier sweeps: their sessions aren't in this sweep's context.
  const missing = covered.flatMap((run) =>
    run.sessionId && !context.sessions.has(run.sessionId) ? [run.sessionId] : []
  );
  if (missing.length) {
    const rows = await tx
      .select({ id: sessions.id, title: sessions.title, userId: sessions.userId })
      .from(sessions)
      .where(inArray(sessions.id, missing));
    for (const session of rows) {
      context.sessions.set(session.id, { title: session.title, userId: session.userId });
    }
  }
  const { title, body } = describeGroup(covered, count, row.groupKey, severity, context);
  return { stored: { title, body } };
}

/** Several runs with one cause: how many, and the newest of them. */
function describeGroup(
  covered: CoveredRun[],
  count: number,
  groupKey: string,
  severity: EscalationSeverity,
  context: WorkspaceContext
): Content {
  const { workspace } = context;
  const { cause, workerId } = parseGroupKey(groupKey);
  const newestFirst = [...covered].sort((a, b) => b.at.getTime() - a.at.getTime());
  const listed = newestFirst.slice(0, MAX_LISTED_RUNS);
  const title = {
    runner_lost: `${workerId} lost ${count} runs in ${workspace.name}`,
    sandbox_start: `${count} runs in ${workspace.name} couldn't start on ${workerId}`,
    out_of_memory: `${count} runs in ${workspace.name} ran out of memory on ${workerId}`,
  }[cause];
  const body = [
    `The watchdog escalated ${severity === "critical" ? "a critical problem" : "a warning"} in the workspace "${workspace.name}".`,
    "",
    `${title}. They share a worker and a cause, so they are one escalation. Later ones join it without another alert.`,
    "",
    ...listed.map((run) => {
      const session = run.sessionId ? context.sessions.get(run.sessionId) : undefined;
      const where = session ? `"${clip(session.title, 60)}" /${workspace.slug}/sessions/${run.sessionId}` : run.runId;
      return `- ${run.at.toISOString().slice(0, 16).replace("T", " ")} UTC, ${run.kind ?? "failed"}: ${where}`;
    }),
    ...(count > listed.length ? [`- and ${count - listed.length} more`] : []),
  ].join("\n");
  return {
    title: clip(title, MAX_TITLE_CHARS),
    inboxTitle: clip(title, MAX_TITLE_CHARS),
    preview: firstLine(newestFirst[0]?.message ?? title),
    body: clip(body, MAX_BODY_CHARS),
  };
}

/** One run's problem. */
function describe(candidate: Candidate, context: WorkspaceContext): Content {
  const { workspace } = context;
  const session = candidate.sessionId ? context.sessions.get(candidate.sessionId) : undefined;
  const subject = session ? `"${session.title}"` : workspace.name;
  const title =
    candidate.kind === null
      ? `A run failed in ${subject}`
      : `${kindLabel(candidate.kind)} in ${subject}`;
  const link = candidate.sessionId
    ? `/${workspace.slug}/sessions/${candidate.sessionId}`
    : `/${workspace.slug}`;
  const details = [
    candidate.kinds.length ? `Issue: ${candidate.kinds.join(", ")}` : null,
    candidate.workerId ? `Worker: ${candidate.workerId}` : null,
    candidate.issues > 0
      ? `${candidate.issues} issue${candidate.issues === 1 ? "" : "s"} in the last 24 hours`
      : null,
    `First seen: ${candidate.firstAt}`,
    `Last seen: ${candidate.lastAt}`,
    `Run: ${candidate.runId}`,
    session ? `Session: ${session.title} (${candidate.sessionId})` : null,
  ].filter((line): line is string => Boolean(line));
  const body = [
    `The watchdog escalated ${candidate.severity === "critical" ? "a critical problem" : "a warning"} in the workspace "${workspace.name}".`,
    "",
    candidate.message,
    "",
    ...details,
    `Open it: ${link}`,
  ].join("\n");
  return {
    title: clip(title, MAX_TITLE_CHARS),
    inboxTitle: clip(`Something needs attention in ${workspace.name}`, MAX_TITLE_CHARS),
    preview: firstLine(candidate.message),
    body: clip(body, MAX_BODY_CHARS),
  };
}

/**
 * Sweep every `WATCHDOG_INTERVAL_MS`, in this process. Safe to run in every
 * backend instance at once: sweeps take turns per problem. A failure is logged once and the next tick retries.
 */
export function startWatchdog() {
  const g = globalThis as unknown as { __apexWatchdog?: ReturnType<typeof setInterval> };
  if (g.__apexWatchdog) return;

  let sweeping = false;
  let failing = false;
  g.__apexWatchdog = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      const result = await sweepWatchdog();
      if (Object.values(result).some((count) => count > 0)) {
        console.log(
          `[watchdog] ${result.escalated} new escalation(s), ${result.reopened} reopened, ` +
            `${result.joined} run(s) added to one, ${result.raised} raised to critical, ` +
            `${result.notified} notification(s).`
        );
      }
      if (failing) console.log("[watchdog] Recovered.");
      failing = false;
    } catch (err) {
      // Typically the database is down; say so once, not every minute.
      if (!failing) console.error("[watchdog] Sweep failed; retrying quietly:", err);
      failing = true;
    } finally {
      sweeping = false;
    }
  }, WATCHDOG_INTERVAL_MS);
  g.__apexWatchdog.unref();
}

/** Stop this instance's watchdog: a draining process does. Safe when it was
 *  never started; the new container starts its own. */
export function stopWatchdog() {
  const g = globalThis as unknown as { __apexWatchdog?: ReturnType<typeof setInterval> };
  if (!g.__apexWatchdog) return;
  clearInterval(g.__apexWatchdog);
  delete g.__apexWatchdog;
}
