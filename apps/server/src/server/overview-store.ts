// The account landing page's dashboard. Every query is
// scoped to the workspaces the caller belongs to: `workspace_members` is the
// only way in, exactly like every workspace route.
//
// The per-workspace numbers are aggregates of data the workspace's members can
// already see. `recentSessions` and `unreadInbox` are the caller's own, and the
// open escalations belong to the caller's workspaces. Nothing here returns
// another account's session content or inbox.
import { and, asc, desc, eq, gt, gte, inArray, isNull, sql } from "drizzle-orm";

import type { PlatformOverview } from "@apex/protocol/director";
import { TASK_STATUSES } from "@apex/protocol/tasks";
import type { RunInfo, RunStatus } from "@apex/protocol/sessions";

import { db } from "./db/index.ts";
import {
  ACTIVE_RUN_STATUSES,
  inboxItems,
  runs,
  sessions,
  tasks,
  workers,
  workspaceMembers,
  workspaces,
} from "./db/schema.ts";
import { escalationsForOverview } from "./escalations-store.ts";
import { WORKER_LEASE_MS } from "./worker-lease.ts";

/** Runs that failed in this window are reported as "failed 24h". */
const FAILED_RUN_WINDOW_MS = 24 * 60 * 60 * 1_000;
/** The caller's most recent sessions the landing page lists. */
const RECENT_SESSIONS_LIMIT = 10;
/** Open escalations the landing page lists; only the newest are shown. */
const OPEN_ESCALATIONS_LIMIT = 25;

const countRows = sql<number>`count(*)`;

/** One workspace the caller belongs to, before the other queries fill it in. */
type Membership = {
  id: string;
  name: string;
  slug: string;
  role: PlatformOverview["workspaces"][number]["role"];
};

/**
 * The landing page's aggregates over every workspace the user is a member of.
 * An account with no workspace gets zeroes and empty lists; the dashboard
 * renders its empty state and a button to create one.
 */
export async function getPlatformOverview(userId: string): Promise<PlatformOverview> {
  const memberships: Membership[] = await db()
    .select({
      id: workspaces.id,
      name: workspaces.name,
      slug: workspaces.slug,
      role: workspaceMembers.role,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(asc(workspaces.createdAt), asc(workspaces.id));

  if (memberships.length === 0) return emptyOverview();

  const workspaceIds = memberships.map((workspace) => workspace.id);
  const failedSince = new Date(Date.now() - FAILED_RUN_WINDOW_MS);
  const onlineSince = new Date(Date.now() - WORKER_LEASE_MS);

  const [
    sessionCountRows,
    activeRunRows,
    failedRunRows,
    taskCountRows,
    unreadRows,
    recentRows,
    escalationRows,
    [onlineWorkerRow],
  ] = await Promise.all([
    // Chat sessions that aren't archived, all members' — the workspace-wide
    // aggregate the overview contract defines (not just the caller's chats).
    db()
      .select({ workspaceId: sessions.workspaceId, total: countRows })
      .from(sessions)
      .where(
        and(
          inArray(sessions.workspaceId, workspaceIds),
          eq(sessions.kind, "chat"),
          isNull(sessions.archivedAt)
        )
      )
      .groupBy(sessions.workspaceId),
    // Runs that are queued or running, joined to the workspace through their
    // session.
    db()
      .select({ workspaceId: sessions.workspaceId, status: runs.status, total: countRows })
      .from(runs)
      .innerJoin(sessions, eq(sessions.id, runs.sessionId))
      .where(
        and(
          inArray(sessions.workspaceId, workspaceIds),
          inArray(runs.status, [...ACTIVE_RUN_STATUSES])
        )
      )
      .groupBy(sessions.workspaceId, runs.status),
    db()
      .select({ workspaceId: sessions.workspaceId, total: countRows })
      .from(runs)
      .innerJoin(sessions, eq(sessions.id, runs.sessionId))
      .where(
        and(
          inArray(sessions.workspaceId, workspaceIds),
          eq(runs.status, "failed"),
          gte(runs.finishedAt, failedSince)
        )
      )
      .groupBy(sessions.workspaceId),
    // Tasks that aren't archived, by status.
    db()
      .select({ workspaceId: tasks.workspaceId, status: tasks.status, total: countRows })
      .from(tasks)
      .where(and(inArray(tasks.workspaceId, workspaceIds), isNull(tasks.archivedAt)))
      .groupBy(tasks.workspaceId, tasks.status),
    // The caller's unread inbox items, per workspace.
    db()
      .select({ workspaceId: inboxItems.workspaceId, total: countRows })
      .from(inboxItems)
      .where(
        and(
          inArray(inboxItems.workspaceId, workspaceIds),
          eq(inboxItems.userId, userId),
          eq(inboxItems.archived, false),
          eq(inboxItems.unread, true)
        )
      )
      .groupBy(inboxItems.workspaceId),
    // The caller's own non-archived chats, across all their workspaces.
    db()
      .select({
        id: sessions.id,
        title: sessions.title,
        updatedAt: sessions.updatedAt,
        activeRun: sessions.activeRun,
        lastRun: sessions.lastRun,
        workspaceId: workspaces.id,
        workspaceName: workspaces.name,
        workspaceSlug: workspaces.slug,
      })
      .from(sessions)
      .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
      .where(
        and(
          inArray(sessions.workspaceId, workspaceIds),
          eq(sessions.userId, userId),
          eq(sessions.kind, "chat"),
          isNull(sessions.archivedAt)
        )
      )
      .orderBy(desc(sessions.updatedAt), desc(sessions.id))
      .limit(RECENT_SESSIONS_LIMIT),
    // Watchdog escalations: problems in the caller's workspaces that nobody has
    // resolved or dismissed yet. An old database without the table (the
    // directors migration hasn't run yet during a deploy) reports none.
    // During a rolling deploy the previous release's database may not have
    // the directors migration yet; then there is nothing to report.
    escalationsForOverview(userId, OPEN_ESCALATIONS_LIMIT).catch((error) => {
      if (pgErrorCode(error) === "42P01") return [];
      throw error;
    }),
    // Workers are server-wide: the count names no workspace and carries no
    // workspace data. A worker is online while its lease is fresh.
    db()
      .select({ total: countRows })
      .from(workers)
      .where(gt(workers.lastSeenAt, onlineSince)),
  ]);

  const sessionCounts = byWorkspace(sessionCountRows);
  const failedRunCounts = byWorkspace(failedRunRows);
  const unreadCounts = byWorkspace(unreadRows);
  const queuedRunCounts = new Map<string, number>();
  const runningRunCounts = new Map<string, number>();
  for (const row of activeRunRows) {
    if (!row.workspaceId) continue;
    const target = row.status === "queued" ? queuedRunCounts : runningRunCounts;
    target.set(row.workspaceId, (target.get(row.workspaceId) ?? 0) + row.total);
  }

  const taskCounts = new Map<string, Record<string, number>>();
  for (const row of taskCountRows) {
    const counts = taskCounts.get(row.workspaceId) ?? emptyTaskCounts();
    counts[row.status] = row.total;
    taskCounts.set(row.workspaceId, counts);
  }

  const overviewWorkspaces = memberships.map((membership) => {
    const queued = queuedRunCounts.get(membership.id) ?? 0;
    const running = runningRunCounts.get(membership.id) ?? 0;
    return {
      id: membership.id,
      name: membership.name,
      slug: membership.slug,
      role: membership.role,
      sessions: sessionCounts.get(membership.id) ?? 0,
      activeRuns: queued + running,
      failedRuns24h: failedRunCounts.get(membership.id) ?? 0,
      tasks: taskCounts.get(membership.id) ?? emptyTaskCounts(),
      unreadInbox: unreadCounts.get(membership.id) ?? 0,
    };
  });

  const totals = overviewWorkspaces.reduce(
    (sum, workspace) => ({
      workspaces: sum.workspaces + 1,
      activeRuns: sum.activeRuns + workspace.activeRuns,
      queuedRuns: sum.queuedRuns + (queuedRunCounts.get(workspace.id) ?? 0),
      failedRuns24h: sum.failedRuns24h + workspace.failedRuns24h,
      unreadInbox: sum.unreadInbox + workspace.unreadInbox,
      tasksInReview: sum.tasksInReview + (workspace.tasks.in_review ?? 0),
      onlineWorkers: sum.onlineWorkers,
    }),
    {
      workspaces: 0,
      activeRuns: 0,
      queuedRuns: 0,
      failedRuns24h: 0,
      unreadInbox: 0,
      tasksInReview: 0,
      onlineWorkers: onlineWorkerRow?.total ?? 0,
    }
  );

  return {
    totals,
    workspaces: overviewWorkspaces,
    recentSessions: recentRows.map((row) => ({
      id: row.id,
      title: row.title,
      workspace: { id: row.workspaceId, name: row.workspaceName, slug: row.workspaceSlug },
      updatedAt: row.updatedAt.toISOString(),
      status: sessionStatus(row.activeRun, row.lastRun),
    })),
    escalations: escalationRows,
  };
}

/** A session's landing-page state: its active run, or why its last one ended. */
function sessionStatus(
  activeRun: RunInfo | null,
  lastRun: RunInfo | null
): "idle" | "queued" | "running" | "failed" {
  const active: RunStatus | undefined = activeRun?.status;
  if (active === "running") return "running";
  if (active === "queued") return "queued";
  return lastRun?.status === "failed" ? "failed" : "idle";
}

function byWorkspace(rows: { workspaceId: string | null; total: number }[]): Map<string, number> {
  return new Map(
    rows.flatMap((row) => (row.workspaceId ? [[row.workspaceId, row.total] as const] : []))
  );
}

function emptyTaskCounts(): Record<string, number> {
  return Object.fromEntries(TASK_STATUSES.map((status) => [status, 0]));
}

function emptyOverview(): PlatformOverview {
  return {
    totals: {
      workspaces: 0,
      activeRuns: 0,
      queuedRuns: 0,
      failedRuns24h: 0,
      unreadInbox: 0,
      tasksInReview: 0,
      onlineWorkers: 0,
    },
    workspaces: [],
    recentSessions: [],
    escalations: [],
  };
}
