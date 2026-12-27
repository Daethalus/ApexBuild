// Session store backed by Postgres (tables in `./db/schema.ts`).
//
// Every change to a session goes through `appendEvents`: in one transaction
// the events are applied to the stored state with the shared reducer and
// appended to the session's event log, so a snapshot's `cursor` is always
// exact. That transaction locks the session row, which also puts concurrent
// writers in order. `./event-log` streams the log to browsers.
//
// Streaming deltas are merged first: consecutive `text-delta` /
// `reasoning-delta` events for the same message become one event. Workers
// emit a delta per token or two but send them in batches (every ~40 ms), so
// each batch shrinks to a few events. Without this a long reply could fill the
// log's retention window by itself (forcing every reconnecting client into a
// `reset`) and would cost one row per token.
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

import { applySessionEvent, type SessionState } from "../lib/sessions/reducer.ts";
import {
  type ChatMessage,
  isManagerSessionKind,
  isTerminalRunStatus,
  type QueuedMessage,
  type RunInfo,
  type SessionDetail,
  type SessionEvent,
  type SessionEventEnvelope,
  type SessionSummary,
  type Subagent,
} from "@apex/protocol/sessions";

import { db, isUuid, type Tx } from "./db/index.ts";
import { deploysFor } from "./deploys.ts";
import {
  ACTIVE_RUN_STATUSES,
  files,
  type MessageRow,
  messages,
  queuedMessages,
  runs,
  sessionEvents,
  type SessionRow,
  sessions,
  type SubagentRow,
  subagents,
  tasks,
} from "./db/schema.ts";
import { readableBy } from "./session-access.ts";
import { signal } from "./signals.ts";
import { sessionRepositoriesFor } from "./git-store.ts";
import { deleteStoredFiles, markAttached, sessionStorageKeys, toAttachment } from "./files/store.ts";
import type { FileAttachment } from "@apex/protocol/files";

export const DEFAULT_SESSION_TITLE = "New session";
/**
 * The title a director session starts with. Its first prompt replaces it, the
 * same way `DEFAULT_SESSION_TITLE` is replaced in a chat.
 */
export const DIRECTOR_SESSION_TITLE = "Director";
const MAX_TITLE_LENGTH = 80;

/** Events kept per session. Older cursors get a `reset` and reload the snapshot. */
const MAX_RETAINED_EVENTS = 5_000;
/** The log is trimmed each time this many events have been appended. */
const TRIM_EVERY = 500;
/** Longest merged delta. */
const MAX_COALESCED_CHARS = 8_192;

/** Session ids are UUIDs. Anything else can't exist, and Postgres would reject it. */
export const isSessionId = (id: string) => isUuid(id);

/** The session's anchor workspace, or its absence for an account-level session. */
const inWorkspace = (workspaceId: string | null) =>
  workspaceId === null ? isNull(sessions.workspaceId) : eq(sessions.workspaceId, workspaceId);

type SummaryFields = Pick<
  SessionRow,
  | "id"
  | "title"
  | "createdAt"
  | "updatedAt"
  | "lastActivityAt"
  | "agent"
  | "activeRun"
  | "lastRun"
  | "archivedAt"
  | "pinnedAt"
>;

/** Short "currently doing" hint while a run is active or subagents are awaited. */
export function sessionActivity(
  s: Pick<SessionRow, "activeRun" | "agent">,
  waitingForSubagents = false
): string | null {
  const run = s.activeRun;
  if (run) {
    if (run.status === "queued") return run.waiting ? `Queued (${run.waiting})` : "Queued";
    const manager = s.agent?.manager;
    const step = manager?.status === "running" ? manager.step.trim() : "";
    return step || "Running";
  }
  return waitingForSubagents ? "Waiting for subagents" : null;
}

/** The summary every session list/detail carries. */
export const toSessionSummary = (
  s: SummaryFields,
  waitingForSubagents = false
): SessionSummary => ({
  id: s.id,
  title: s.title,
  createdAt: s.createdAt.toISOString(),
  updatedAt: s.updatedAt.toISOString(),
  lastActivityAt: s.lastActivityAt.toISOString(),
  activity: sessionActivity(s, waitingForSubagents),
  archivedAt: s.archivedAt?.toISOString() ?? null,
  pinnedAt: s.pinnedAt?.toISOString() ?? null,
  activeRun: s.activeRun ?? null,
  lastRun: s.lastRun ?? null,
  waitingForSubagents,
});

/**
 * Whether the session is waiting for subagents: it has a row the platform
 * still owes it a report for, and no run of its own is active (an active run,
 * the wake-up included, is what the icon shows instead). `delivery` stays
 * `pending` while subagents are queued or running, while their branches merge
 * into the session's, and until the wake run is queued; it becomes `delivered`
 * in that run's transaction (or a user turn) and `suppressed` on "Stop all".
 * `subagents_pending_idx` covers the lookup.
 */
export const waitingForSubagents = sql<boolean>`(${sessions}.${sessions.activeRun} is null and exists (
  select 1 from ${subagents} sub
  where sub.parent_session_id = ${sessions}.${sessions.id}
    and sub.delivery = 'pending'
))`;

/** Any subagent row this chat still has to report, for a single session. */
export async function hasPendingSubagents(tx: Tx, parentSessionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: subagents.id })
    .from(subagents)
    .where(
      and(eq(subagents.parentSessionId, parentSessionId), eq(subagents.delivery, "pending"))
    )
    .limit(1);
  return !!row;
}

/**
 * The sidebar's order: pinned sessions first (most recently pinned first),
 * then everything else by the last change, newest first. It matches
 * `sortSessions` in the browser so an optimistic pin doesn't move again on the
 * next refresh.
 */
const sidebarOrder = [
  sql`${sessions.pinnedAt} desc nulls last`,
  desc(sessions.updatedAt),
] as const;

/** The sessions in the sidebar: this user's chats in the workspace that aren't archived. */
export async function listSessions(userId: string, workspaceId: string): Promise<SessionSummary[]> {
  const rows = await db()
    .select({
      id: sessions.id,
      title: sessions.title,
      createdAt: sessions.createdAt,
      updatedAt: sessions.updatedAt,
      lastActivityAt: sessions.lastActivityAt,
      agent: sessions.agent,
      archivedAt: sessions.archivedAt,
      pinnedAt: sessions.pinnedAt,
      activeRun: sessions.activeRun,
      lastRun: sessions.lastRun,
      waitingForSubagents,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.workspaceId, workspaceId),
        eq(sessions.userId, userId),
        eq(sessions.kind, "chat"),
        isNull(sessions.archivedAt)
      )
    )
    .orderBy(...sidebarOrder);
  return rows.map((row) => toSessionSummary(row, row.waitingForSubagents));
}

/** Settings → Archived sessions: this user's archived chats, most recently archived first. */
export async function listArchivedSessions(
  userId: string,
  workspaceId: string
): Promise<SessionSummary[]> {
  const rows = await db()
    .select({
      id: sessions.id,
      title: sessions.title,
      createdAt: sessions.createdAt,
      updatedAt: sessions.updatedAt,
      lastActivityAt: sessions.lastActivityAt,
      agent: sessions.agent,
      archivedAt: sessions.archivedAt,
      pinnedAt: sessions.pinnedAt,
      activeRun: sessions.activeRun,
      lastRun: sessions.lastRun,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.workspaceId, workspaceId),
        eq(sessions.userId, userId),
        eq(sessions.kind, "chat"),
        isNotNull(sessions.archivedAt)
      )
    )
    .orderBy(desc(sessions.archivedAt));
  // Archived sessions clear the status, like `lastRun`.
  return rows.map((row) => toSessionSummary(row));
}

/** The session with its messages and subagents, as of one point in its log (`cursor`). */
export async function getSession(
  id: string,
  userId: string,
  workspaceId: string | null
): Promise<SessionDetail | null> {
  if (!isSessionId(id)) return null;
  return db().transaction(
    async (tx) => {
      const [s] = await tx.select().from(sessions)
        .where(
          and(
            eq(sessions.id, id),
            inWorkspace(workspaceId),
            // Automatic workflow runs (schedule, webhook, task events) have no
            // member behind them, so their transcript belongs to the
            // workspace: any member who can see the run can read it. Task
            // sessions belong to their task in the same way.
            readableBy(userId)
          )
        );
      if (!s) return null;
      const parent = s.kind === "subagent" ? await parentOf(tx, id) : undefined;
      const [task] =
        s.kind === "task" && s.taskId
          ? await tx
              .select({ id: tasks.id, number: tasks.number, title: tasks.title })
              .from(tasks)
              .where(eq(tasks.id, s.taskId))
          : [];
      const subagentRows = isManagerSessionKind(s.kind) ? await loadSubagents(tx, id) : [];
      const taskIds = subagentRows.flatMap((row) => (row.taskId ? [row.taskId] : []));
      const taskRows = taskIds.length
        ? await tx
            .select({ id: tasks.id, number: tasks.number })
            .from(tasks)
            .where(inArray(tasks.id, taskIds))
        : [];
      const taskNumbers = new Map(taskRows.map((row) => [row.id, row.number]));
      // Archived sessions clear the status, like `lastRun`.
      const waiting =
        isManagerSessionKind(s.kind) && !s.archivedAt && !s.activeRun
          ? await hasPendingSubagents(tx, id)
          : false;
      return {
        ...toSessionSummary(s, waiting),
        kind: s.kind,
        ...(parent && { parent }),
        ...(task && { task }),
        subagents: subagentRows.map((row) =>
          toSubagent(row, row.taskId ? (taskNumbers.get(row.taskId) ?? null) : null)
        ),
        messages: await loadMessages(tx, id),
        queued: isManagerSessionKind(s.kind) ? await loadQueuedMessages(tx, id) : [],
        repositories: workspaceId ? await sessionRepositoriesFor(tx, id, workspaceId) : [],
        deploys: await deploysFor(tx, id),
        previewPublic: s.previewPublic,
        autonomy: s.autonomy,
        agent: s.agent,
        activeRun: s.activeRun,
        agentId: s.agentId,
        cursor: s.lastSeq,
      };
    },
    // One snapshot for both reads, so the messages match `cursor`.
    { isolationLevel: "repeatable read", accessMode: "read only" }
  );
}

/** The subagents spawned in a session, oldest first. */
export async function loadSubagents(tx: Tx, parentSessionId: string): Promise<SubagentRow[]> {
  return tx
    .select()
    .from(subagents)
    .where(eq(subagents.parentSessionId, parentSessionId))
    .orderBy(asc(subagents.createdAt), asc(subagents.id));
}

export function toSubagent(row: SubagentRow, taskNumber?: number | null): Subagent {
  return {
    id: row.id,
    sessionId: row.sessionId,
    batchId: row.batchId,
    agentId: row.agentId,
    agentName: row.agentName,
    title: row.title,
    status: row.status,
    attempts: row.attempts,
    step: row.step,
    ...(row.model && { model: row.model }),
    ...(row.runtime && { runtime: row.runtime }),
    task: row.taskId && taskNumber != null ? { id: row.taskId, number: taskNumber } : null,
    ...(row.error && { error: row.error }),
    ...(row.stats && { stats: row.stats }),
    createdAt: row.createdAt.toISOString(),
    ...(row.startedAt && { startedAt: row.startedAt.toISOString() }),
    ...(row.finishedAt && { finishedAt: row.finishedAt.toISOString() }),
  };
}

/** For a subagent session: its manager's session and the subagent row. */
async function parentOf(tx: Tx, sessionId: string) {
  const [row] = await tx
    .select({ subagentId: subagents.id, sessionId: subagents.parentSessionId, title: sessions.title })
    .from(subagents)
    .innerJoin(sessions, eq(sessions.id, subagents.parentSessionId))
    .where(eq(subagents.sessionId, sessionId));
  return row ? { sessionId: row.sessionId, title: row.title, subagentId: row.subagentId } : undefined;
}

export async function createSession(
  title: string | undefined,
  workspaceId: string,
  userId: string
): Promise<SessionSummary> {
  // A transaction, so the session and the workflows its creation fires
  // commit together (see `dispatchSessionEvents`).
  return db().transaction(async (tx) => {
    const [row] = await tx
      .insert(sessions)
      .values({ title: normalizeTitle(title) ?? DEFAULT_SESSION_TITLE, workspaceId, userId })
      .returning();
    const { dispatchSessionEvents } = await import("./workflow-triggers.ts");
    await dispatchSessionEvents(tx, {
      workspaceId,
      session: row,
      event: { on: "created" },
    });
    return toSessionSummary(row);
  });
}

/**
 * Archive a session: it leaves the sidebar (and every other regular list) and
 * waits under Settings → Archived sessions until the user restores it or
 * deletes it for good with `deleteSession`.
 *
 * Archiving is reversible, so nothing is removed. Active runs are cancelled
 * afterwards (inside the transaction the session is only marked archived): an
 * archived session must not keep working invisibly. The sidebar status is
 * cleared too, so a restored session doesn't come back with a stale icon.
 * Only chats can be archived: subagent and workflow transcripts aren't on the
 * sidebar, so archiving them would hide nothing.
 */
export async function archiveSession(
  id: string,
  userId: string,
  workspaceId: string
): Promise<"archived" | "not-found" | "not-chat"> {
  if (!isSessionId(id)) return "not-found";

  const result = await db().transaction(async (tx) => {
    // The session lock puts a concurrent `startRun` in order: it either queued
    // its run before this commits (and the run is cancelled below) or sees
    // `activeRun` and refuses. No run locks are taken here, keeping the lock
    // order runs-before-sessions intact for everyone else.
    const session = await lockSession(tx, id);
    if (!session || session.workspaceId !== workspaceId || session.userId !== userId) {
      return "not-found" as const;
    }
    // Subagent and workflow transcripts aren't chats; they have no sidebar
    // row to leave and aren't listed under Settings → Archived sessions.
    if (session.kind !== "chat") return "not-chat" as const;

    const children = await tx
      .select({ runId: subagents.runId })
      .from(subagents)
      .innerJoin(runs, eq(runs.id, subagents.runId))
      .where(
        and(
          eq(subagents.parentSessionId, id),
          inArray(runs.status, ACTIVE_RUN_STATUSES)
        )
      );

    const archivedAt = session.archivedAt ?? new Date();
    await tx
      .update(sessions)
      .set({
        // Re-archiving keeps the first time, so the list's order is stable.
        archivedAt,
        lastRun: null,
        autoWakes: 0,
      })
      .where(eq(sessions.id, id));

    // The session-event fires once, when the session actually leaves the
    // sidebar: re-archiving an already-archived session changes nothing.
    if (!session.archivedAt) {
      const { dispatchSessionEvents } = await import("./workflow-triggers.ts");
      await dispatchSessionEvents(tx, {
        workspaceId,
        session: { ...session, archivedAt, lastRun: null },
        event: { on: "archived" },
      });
    }

    return {
      activeRunId: session.activeRun?.id ?? null,
      runIds: children.map((row) => row.runId),
    };
  });
  if (typeof result === "string") return result;

  const { cancelRun } = await import("./runs.ts");
  const runIds = [...result.runIds, ...(result.activeRunId ? [result.activeRunId] : [])];
  for (const runId of runIds) {
    await cancelRun(runId, workspaceId, userId).catch(() => {});
  }
  return "archived";
}

/**
 * Archive many sessions at once, for the all-sessions screen's selection.
 * Every id goes through `archiveSession`, so runs are cancelled and archived
 * sessions stay restorable; ids that aren't this user's chats in the workspace
 * change nothing. Returns how many sessions the call archived.
 */
export async function archiveSessions(
  ids: string[],
  userId: string,
  workspaceId: string
): Promise<number> {
  let count = 0;
  for (const id of new Set(ids)) {
    if ((await archiveSession(id, userId, workspaceId)) === "archived") count++;
  }
  return count;
}

/**
 * Put an archived session back in the sidebar. Returns `false` if the session
 * isn't the caller's (or doesn't exist). Restoring a session that isn't
 * archived is a no-op that still succeeds — and fires no session event, since
 * nothing changed.
 */
export async function unarchiveSession(
  id: string,
  userId: string,
  workspaceId: string
): Promise<boolean> {
  if (!isSessionId(id)) return false;
  return db().transaction(async (tx) => {
    const session = await lockSession(tx, id);
    if (!session || session.workspaceId !== workspaceId || session.userId !== userId) {
      return false;
    }
    if (session.kind !== "chat") return false;
    if (!session.archivedAt) return true;
    await tx.update(sessions).set({ archivedAt: null }).where(eq(sessions.id, id));
    const { dispatchSessionEvents } = await import("./workflow-triggers.ts");
    await dispatchSessionEvents(tx, {
      workspaceId,
      session: { ...session, archivedAt: null },
      event: { on: "unarchived" },
    });
    return true;
  });
}

/**
 * Pin a session to the top of the sidebar, above the "Recent" group. Pinning
 * is organization only: it doesn't touch runs, and everything else about the
 * session stays the same. Pinning a pinned session is a no-op that still
 * succeeds and keeps the first time, so the order between pinned sessions is
 * stable. Only chats can be pinned: subagent and workflow transcripts aren't
 * on the sidebar, so pinning one would show nothing.
 */
export async function pinSession(
  id: string,
  userId: string,
  workspaceId: string
): Promise<"pinned" | "not-found" | "not-chat"> {
  if (!isSessionId(id)) return "not-found";
  const [session] = await db()
    .select({ kind: sessions.kind, pinnedAt: sessions.pinnedAt })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, id),
        eq(sessions.workspaceId, workspaceId),
        eq(sessions.userId, userId)
      )
    );
  if (!session) return "not-found";
  if (session.kind !== "chat") return "not-chat";
  if (!session.pinnedAt) {
    await db().update(sessions).set({ pinnedAt: new Date() }).where(eq(sessions.id, id));
  }
  return "pinned";
}

/**
 * Take a session out of the sidebar's pinned group. Returns `false` if the
 * session isn't the caller's (or doesn't exist). Unpinning a session that
 * isn't pinned is a no-op that still succeeds.
 */
export async function unpinSession(
  id: string,
  userId: string,
  workspaceId: string
): Promise<boolean> {
  if (!isSessionId(id)) return false;
  const [session] = await db()
    .select({ kind: sessions.kind, pinnedAt: sessions.pinnedAt })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, id),
        eq(sessions.workspaceId, workspaceId),
        eq(sessions.userId, userId)
      )
    );
  if (!session || session.kind !== "chat") return false;
  if (session.pinnedAt) {
    await db().update(sessions).set({ pinnedAt: null }).where(eq(sessions.id, id));
  }
  return true;
}

/**
 * Permanently delete a session with its messages, log, runs and files. The
 * sidebar only offers this as a second option, next to archiving (and from
 * Settings → Archived sessions); nothing restores it afterwards. Workers of
 * runs still in progress are told to stop, and open event streams end with
 * `gone`.
 *
 * Deleting a manager also stops the active runs of its subagents first (each
 * in its own transaction); the child sessions then cascade. A subagent
 * session is read-only: delete its manager instead.
 */
export async function deleteSession(
  id: string,
  userId: string,
  workspaceId: string | null
): Promise<"deleted" | "not-found" | "subagent" | "task"> {
  if (!isSessionId(id)) return "not-found";
  const [session] = await db()
    .select({ kind: sessions.kind })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, id),
        inWorkspace(workspaceId),
        eq(sessions.userId, userId)
      )
    );
  if (!session) return "not-found";
  if (session.kind === "subagent") return "subagent";
  // A task's conversation goes with the task (`deleteTask`).
  if (session.kind === "task") return "task";
  return removeSession(id, workspaceId);
}

/**
 * Permanently delete many sessions at once, for the all-sessions screen's
 * selection. Every id goes through `deleteSession`, so active runs are stopped
 * and stored files removed; ids that aren't this user's chats in the workspace
 * change nothing. Returns how many sessions the call deleted.
 */
export async function deleteSessions(
  ids: string[],
  userId: string,
  workspaceId: string
): Promise<number> {
  let count = 0;
  for (const id of new Set(ids)) {
    if ((await deleteSession(id, userId, workspaceId)) === "deleted") count++;
  }
  return count;
}

/**
 * Delete a task's session the way `deleteSession` deletes a chat: its runs
 * and its subagents' runs are stopped, its stored files removed. Deleting the
 * task calls it before the task row goes.
 */
export async function deleteTaskSession(
  id: string,
  workspaceId: string
): Promise<"deleted" | "not-found"> {
  if (!isSessionId(id)) return "not-found";
  return removeSession(id, workspaceId);
}

/** The deletion itself, once the caller has checked who may delete `id`. */
async function removeSession(id: string, workspaceId: string | null): Promise<"deleted" | "not-found"> {
  const children = await db()
    .select({ runId: subagents.runId })
    .from(subagents)
    .innerJoin(runs, eq(runs.id, subagents.runId))
    .where(
      and(
        eq(subagents.parentSessionId, id),
        inArray(runs.status, ACTIVE_RUN_STATUSES)
      )
    );
  const { cancelRun } = await import("./runs.ts");
  for (const { runId } of children) {
    await cancelRun(runId, workspaceId).catch(() => {});
  }

  let fileKeys: string[] = [];
  // A child finishing at the same time can deadlock with the delete; retry once.
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await db().transaction(async (tx) => {
        // Runs before the session row: the lock order every run update uses,
        // and the lock a finishing tool call can pass (see `runs.ts`).
        const active = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.sessionId, id), inArray(runs.status, ACTIVE_RUN_STATUSES)));
        // Locked first, so no upload lands between reading the keys and the delete.
        const target = await lockSession(tx, id);
        // Storage doesn't cascade: read the keys of its files (and its
        // subagents' files) now, delete them once the rows are gone.
        fileKeys = await sessionStorageKeys(tx, id);
        const deleted = await tx
          .delete(sessions)
          .where(and(eq(sessions.id, id), inWorkspace(workspaceId)))
          .returning({ id: sessions.id });
        if (!deleted.length) return "not-found" as const;
        // The payload shows the session in its last state — for a delete, that
        // is the row as it was. Workflow transcripts aren't chats, so the
        // dispatcher never fires for this workflow's own runs anyway. A
        // director session with no anchor has no workspace to dispatch in.
        if (target && workspaceId) {
          const { dispatchSessionEvents } = await import("./workflow-triggers.ts");
          await dispatchSessionEvents(tx, {
            workspaceId,
            session: target,
            event: { on: "deleted" },
          });
        }
        for (const run of active) {
          await signal(tx, { topic: `run:${run.id}`, type: "cancel" });
          await signal(tx, { topic: `run:${run.id}`, type: "closed" });
        }
        await signal(tx, { topic: `session:${id}`, type: "deleted" });
        return "deleted" as const;
      });
      if (result === "deleted") await deleteStoredFiles(fileKeys);
      return result;
    } catch (err) {
      if (attempt === 0 && pgErrorCode(err) === "40P01") continue;
      throw err;
    }
  }
}

/** Lock the session row for the rest of `tx`; `null` if it doesn't exist. */
export async function lockSession(tx: Tx, id: string): Promise<SessionRow | null> {
  if (!isSessionId(id)) return null;
  const [row] = await tx.select().from(sessions).where(eq(sessions.id, id));
  return row ?? null;
}

/** All of the session's messages, in conversation order. */
export async function loadMessages(tx: Tx, sessionId: string): Promise<ChatMessage[]> {
  const rows = await tx
    .select()
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(asc(messages.position));
  return rows.map(toChatMessage);
}

/**
 * The session's queued messages, in the order they will start. The files they carry are already attached to the
 * id their message will get, so they are read back here.
 */
export async function loadQueuedMessages(tx: Tx, sessionId: string): Promise<QueuedMessage[]> {
  const rows = await tx
    .select()
    .from(queuedMessages)
    .where(eq(queuedMessages.sessionId, sessionId))
    .orderBy(asc(queuedMessages.id));
  if (!rows.length) return [];
  const attachments = await tx
    .select()
    .from(files)
    .where(
      and(
        eq(files.sessionId, sessionId),
        inArray(files.messageId, rows.map((row) => row.messageId))
      )
    )
    .orderBy(asc(files.createdAt));
  return rows.map((row) => ({
    messageId: row.messageId,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
    ...(row.agentId && { agentId: row.agentId }),
    ...(() => {
      const own = attachments.filter((file) => file.messageId === row.messageId);
      return own.length ? { attachments: own.map(toAttachment) } : {};
    })(),
  }));
}

/** Whether the session has messages waiting for its active run to end. */
export async function hasQueuedMessages(tx: Tx, sessionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: queuedMessages.id })
    .from(queuedMessages)
    .where(eq(queuedMessages.sessionId, sessionId))
    .limit(1);
  return !!row;
}

/** Whether a message with this id is already waiting in the session's queue. */
export async function hasQueuedMessageId(
  tx: Tx,
  sessionId: string,
  messageId: string
): Promise<boolean> {
  const [row] = await tx
    .select({ id: queuedMessages.id })
    .from(queuedMessages)
    .where(and(eq(queuedMessages.sessionId, sessionId), eq(queuedMessages.messageId, messageId)))
    .limit(1);
  return !!row;
}

/** How many messages wait in the session's queue. */
export async function countQueuedMessages(tx: Tx, sessionId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)` })
    .from(queuedMessages)
    .where(eq(queuedMessages.sessionId, sessionId));
  return row?.count ?? 0;
}

/**
 * Put a message at the end of the session's queue and publish the new queue.
 * The caller holds the session lock and has already claimed the uploads; they
 * are attached to the id the message will get, so the unattached-upload
 * sweeper leaves them alone and the message carries them when it starts.
 */
export async function enqueueMessage(
  tx: Tx,
  session: SessionRow,
  input: {
    messageId: string;
    text: string;
    agentId?: string | null;
    attachments: FileAttachment[];
  }
): Promise<QueuedMessage> {
  const [row] = await tx
    .insert(queuedMessages)
    .values({
      sessionId: session.id,
      messageId: input.messageId,
      text: input.text,
      agentId: input.agentId ?? null,
    })
    .returning();
  await markAttached(
    tx,
    input.attachments.map((file) => file.id),
    input.messageId
  );
  await publishQueue(tx, session.id);
  return {
    messageId: row.messageId,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
    ...(row.agentId && { agentId: row.agentId }),
    ...(input.attachments.length && { attachments: input.attachments }),
  };
}

/**
 * Take a message back out of the session's queue before its turn starts. Returns the storage keys of the files it carried,
 * to delete once the transaction commits, or `null` when it isn't queued (its
 * turn already started).
 */
export async function withdrawQueuedMessage(
  tx: Tx,
  session: SessionRow,
  messageId: string
): Promise<string[] | null> {
  const removed = await tx
    .delete(queuedMessages)
    .where(
      and(eq(queuedMessages.sessionId, session.id), eq(queuedMessages.messageId, messageId))
    )
    .returning({ id: queuedMessages.id });
  if (!removed.length) return null;
  const dropped = await tx
    .delete(files)
    .where(and(eq(files.sessionId, session.id), eq(files.messageId, messageId)))
    .returning({ key: files.storageKey });
  await publishQueue(tx, session.id);
  return dropped.map((row) => row.key);
}

/**
 * Empty the session's queue: what "Stop all" does, so nothing starts behind
 * the run it cancels. Returns the storage keys to delete after the commit.
 */
export async function clearQueuedMessages(tx: Tx, session: SessionRow): Promise<string[]> {
  const removed = await tx
    .delete(queuedMessages)
    .where(eq(queuedMessages.sessionId, session.id))
    .returning({ messageId: queuedMessages.messageId });
  if (!removed.length) return [];
  const dropped = await tx
    .delete(files)
    .where(
      and(
        eq(files.sessionId, session.id),
        inArray(
          files.messageId,
          removed.map((row) => row.messageId)
        )
      )
    )
    .returning({ key: files.storageKey });
  await publishQueue(tx, session.id);
  return dropped.map((row) => row.key);
}

/** Append the session's queue as it is now, so every watcher sees the change. */
export async function publishQueue(tx: Tx, sessionId: string): Promise<void> {
  await appendEvents(tx, sessionId, [
    { type: "queue-updated", queued: await loadQueuedMessages(tx, sessionId) },
  ]);
}

/** The files of a queued message, ready for the message its turn creates. */
export async function queuedMessageFiles(
  tx: Tx,
  sessionId: string,
  messageId: string
): Promise<FileAttachment[]> {
  const rows = await tx
    .select()
    .from(files)
    .where(and(eq(files.sessionId, sessionId), eq(files.messageId, messageId)))
    .orderBy(asc(files.createdAt));
  return rows.map(toAttachment);
}

/**
 * Apply events to the session and append them to its log, as part of `tx`.
 * Browsers following the session get them once `tx` commits. Returns the
 * stored events (fewer than given when deltas were merged), or `null` if the
 * session does not exist.
 */
export async function appendEvents(
  tx: Tx,
  sessionId: string,
  input: SessionEvent[],
  runId?: string
): Promise<SessionEventEnvelope[] | null> {
  const session = await lockSession(tx, sessionId);
  if (!session) return null;
  const events = coalesce(input.map(stripNul));
  if (!events.length) return [];

  // The reducer ignores events for messages it doesn't have, so applying the
  // events to just the messages they touch gives the same result as applying
  // them to the whole conversation.
  const ids = new Set<string>();
  // A run that ends finishes every message still streaming, and the sidebar
  // shows how it ended.
  let endsRun = false;
  // The last run event of the batch decides the sidebar status: a run that
  // ends leaves its result there, one that starts replaces it.
  let lastRun: RunInfo | null | undefined;
  for (const e of events) {
    if (e.type === "message-added") ids.add(e.message.id);
    else if ("messageId" in e) ids.add(e.messageId);
    else if (e.type === "run-updated") {
      if (isTerminalRunStatus(e.run.status)) {
        endsRun = true;
        lastRun = e.run;
      } else {
        lastRun = null;
      }
    }
  }
  const rows =
    ids.size || endsRun
      ? await tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.sessionId, sessionId),
              or(
                ids.size ? inArray(messages.id, [...ids]) : undefined,
                endsRun ? eq(messages.streaming, true) : undefined
              )
            )
          )
          .orderBy(asc(messages.position))
      : [];

  const stored = new Map(rows.map((r) => [r.id, r]));
  const before = rows.map(toChatMessage);
  const unchanged = new Map(before.map((m) => [m.id, m]));
  let state: SessionState = {
    title: session.title,
    updatedAt: session.updatedAt.toISOString(),
    agent: session.agent,
    activeRun: session.activeRun,
    agentId: session.agentId,
    messages: before,
    subagents: [],
  };

  const at = new Date();
  const envelopes: SessionEventEnvelope[] = [];
  /** Position of each message these events add. */
  const added = new Map<string, number>();
  for (const [i, event] of events.entries()) {
    const envelope: SessionEventEnvelope = {
      ...event,
      seq: session.lastSeq + 1 + i,
      at: at.toISOString(),
      ...(runId && { runId }),
    };
    if (event.type === "message-added" && !state.messages.some((m) => m.id === event.message.id)) {
      added.set(event.message.id, envelope.seq);
    }
    state = applySessionEvent(state, envelope);
    envelopes.push(envelope);
  }

  // The reducer never mutates, so a message object that changed identity was changed.
  const kept = new Set(state.messages.map((m) => m.id));
  const removed = rows.filter((r) => !kept.has(r.id)).map((r) => r.id);
  if (removed.length) {
    await tx
      .delete(messages)
      .where(and(eq(messages.sessionId, sessionId), inArray(messages.id, removed)));
  }
  const changed = state.messages.filter((m) => added.has(m.id) || m !== unchanged.get(m.id));
  if (changed.length) {
    await tx
      .insert(messages)
      .values(
        changed.map((m) => {
          const position = added.get(m.id);
          return toMessageRow(
            sessionId,
            m,
            position === undefined ? stored.get(m.id)! : { position, runId: runId ?? null }
          );
        })
      )
      .onConflictDoUpdate({ target: [messages.sessionId, messages.id], set: upsertMessage });
  }

  await tx.insert(sessionEvents).values(
    events.map((event, i) => ({
      sessionId,
      seq: envelopes[i].seq,
      at,
      runId: runId ?? null,
      event,
    }))
  );
  const lastSeq = envelopes.at(-1)!.seq;
  await tx
    .update(sessions)
    .set({
      title: state.title,
      updatedAt: new Date(state.updatedAt),
      // Every event here (including deltas and tool updates) is real activity.
      lastActivityAt: at,
      agent: state.agent,
      activeRun: state.activeRun,
      agentId: state.agentId,
      lastSeq,
      // `undefined` leaves the stored status alone (no run event in the
      // batch). Archived sessions aren't on the sidebar, so nothing marks
      // them; their run would come back cancelled otherwise.
      ...(lastRun !== undefined && !session.archivedAt && { lastRun }),
    })
    .where(eq(sessions.id, sessionId));
  if (
    lastSeq > MAX_RETAINED_EVENTS &&
    Math.floor(lastSeq / TRIM_EVERY) > Math.floor(session.lastSeq / TRIM_EVERY)
  ) {
    await tx
      .delete(sessionEvents)
      .where(
        and(
          eq(sessionEvents.sessionId, sessionId),
          lte(sessionEvents.seq, lastSeq - MAX_RETAINED_EVENTS)
        )
      );
  }
  await signal(tx, { topic: `session:${sessionId}`, type: "events" });
  return envelopes;
}

const upsertMessage = {
  position: sql`excluded.position`,
  role: sql`excluded.role`,
  runId: sql`excluded.run_id`,
  versions: sql`excluded.versions`,
  blocks: sql`excluded.blocks`,
  reasoning: sql`excluded.reasoning`,
  tools: sql`excluded.tools`,
  sources: sql`excluded.sources`,
  streaming: sql`excluded.streaming`,
  kind: sql`excluded.kind`,
  report: sql`excluded.report`,
  attachments: sql`excluded.attachments`,
};

function toChatMessage(r: MessageRow): ChatMessage {
  return {
    id: r.id,
    role: r.role,
    versions: r.versions,
    ...(r.blocks && { blocks: r.blocks }),
    ...(r.reasoning && { reasoning: r.reasoning }),
    ...(r.tools && { tools: r.tools }),
    ...(r.sources && { sources: r.sources }),
    ...(r.streaming && { streaming: true }),
    ...(r.kind && { kind: r.kind }),
    ...(r.report && { report: r.report }),
    ...(r.attachments?.length && { attachments: r.attachments }),
  };
}

function toMessageRow(
  sessionId: string,
  m: ChatMessage,
  { position, runId }: Pick<MessageRow, "position" | "runId">
): MessageRow {
  return {
    sessionId,
    id: m.id,
    position,
    role: m.role,
    runId,
    versions: m.versions,
    blocks: m.blocks ?? null,
    reasoning: m.reasoning ?? null,
    tools: m.tools ?? null,
    sources: m.sources ?? null,
    streaming: m.streaming ?? false,
    kind: m.kind ?? null,
    report: m.report ?? null,
    attachments: m.attachments?.length ? m.attachments : null,
  };
}

type DeltaEvent = Extract<SessionEvent, { type: "text-delta" | "reasoning-delta" }>;

const isDelta = (event: SessionEvent): event is DeltaEvent =>
  event.type === "text-delta" || event.type === "reasoning-delta";

/** Merge consecutive deltas for the same message, up to `MAX_COALESCED_CHARS`. */
function coalesce(events: SessionEvent[]): SessionEvent[] {
  const out: SessionEvent[] = [];
  for (const event of events) {
    const prev = out.at(-1);
    if (
      prev &&
      isDelta(prev) &&
      isDelta(event) &&
      prev.type === event.type &&
      prev.messageId === event.messageId &&
      prev.delta.length + event.delta.length <= MAX_COALESCED_CHARS
    ) {
      out[out.length - 1] = { ...prev, delta: prev.delta + event.delta };
    } else {
      out.push(event);
    }
  }
  return out;
}

/**
 * Postgres can't store U+0000 in text or jsonb, and model output or tool
 * results (e.g. a fetched binary file) may contain it. Drop it.
 */
export function stripNul<T>(value: T): T {
  const json = JSON.stringify(value);
  // `\u0000` preceded by an even number of backslashes is an escaped NUL;
  // after an odd number it is literal text ("\\u0000").
  const nul = /(?<!\\)((?:\\\\)*)\\u0000/g;
  return nul.test(json) ? JSON.parse(json.replace(nul, "$1")) : value;
}

/**
 * Placeholder title for a session still named `DEFAULT_SESSION_TITLE`, cut
 * from its first prompt (or null). The agent that answers that prompt is
 * asked for a proper title (`generatedTitle`).
 */
export function autoTitle(currentTitle: string, prompt: string): string | null {
  if (currentTitle !== DEFAULT_SESSION_TITLE) return null;
  return normalizeTitle(prompt) ?? null;
}

/**
 * The placeholder title a director session takes from its first prompt, ready
 * to store, or null once it has a title of its own. Director sessions start
 * as `DIRECTOR_SESSION_TITLE` and then follow the same `generatedTitle` rule
 * as chats, so the agent's own title replaces the prompt's cut.
 */
export function directorAutoTitle(currentTitle: string, prompt: string): string | null {
  if (currentTitle !== DIRECTOR_SESSION_TITLE) return null;
  return normalizeTitle(prompt) ?? null;
}

/** Whether `currentTitle` is still the placeholder `autoTitle` cut from `prompt`. */
export function isPlaceholderTitle(currentTitle: string, prompt: string): boolean {
  return currentTitle === normalizeTitle(prompt);
}

/**
 * What a user message's placeholder title is cut from: its text, or the names
 * of its files when it has no text.
 */
export function messageTitleSource(message: Pick<ChatMessage, "versions" | "attachments">): string {
  return message.versions[0]?.trim() || (message.attachments ?? []).map((f) => f.name).join(", ");
}

/**
 * The title an agent generated for a session whose first prompt was
 * `prompt`, ready to store, or null to ignore it: the session's title is no
 * longer that prompt's placeholder (renamed, or already titled), or the
 * agent's title is empty.
 */
export function generatedTitle(currentTitle: string, prompt: string, title: string): string | null {
  if (!isPlaceholderTitle(currentTitle, prompt)) return null;
  const t = normalizeTitle(title);
  return t && t !== currentTitle ? t : null;
}

export function newMessageId() {
  return `msg-${crypto.randomUUID()}`;
}

function normalizeTitle(title: string | undefined) {
  const t = title?.replace(/\s+/g, " ").trim();
  if (!t) return undefined;
  return t.length > MAX_TITLE_LENGTH ? `${t.slice(0, MAX_TITLE_LENGTH - 1)}…` : t;
}
