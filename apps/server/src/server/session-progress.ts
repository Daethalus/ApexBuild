// A lightweight progress view of one session: run status and current
// activity, the last N tool calls with truncated results, counts of tool
// calls and pushed commits, the latest test result, and summarized activity
// after a `since` cursor. Reads the messages' tool fields and the retained
// session event log instead of the whole transcript.
import { and, asc, eq, gt, isNotNull, isNull } from "drizzle-orm";

import {
  isManagerSessionKind,
  type SessionProgress,
} from "@apex/protocol/sessions";

import { db, isUuid } from "./db/index.ts";
import { messages, sessionEvents, sessions } from "./db/schema.ts";
import { readableBy } from "./session-access.ts";
import { hasPendingSubagents, toSessionSummary } from "./sessions-store.ts";
import {
  MAX_PROGRESS_EVENTS,
  summarizeProgressEvents,
  summarizeProgressTools,
  toolCallsOf,
  type ProgressSince,
} from "./session-progress-core.ts";

/** Raw event rows read per poll; enough for busy replies, bounded for size. */
const RAW_EVENT_ROWS = 500;
/** Default number of recent tool calls shown. */
export const DEFAULT_PROGRESS_LIMIT = 10;
/** Most recent tool calls one call may ask for. */
export const MAX_PROGRESS_LIMIT = 50;

/** A bad `since` value (the route turns this into a 400). */
export class SessionProgressQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionProgressQueryError";
  }
}

const inWorkspace = (workspaceId: string | null) =>
  workspaceId === null ? isNull(sessions.workspaceId) : eq(sessions.workspaceId, workspaceId);

/** Parse `since`: a session event cursor (digits) or an ISO 8601 timestamp. */
export function parseProgressSince(raw: string | undefined): ProgressSince | null {
  if (raw === undefined) return null;
  const value = raw.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return { kind: "cursor", seq: Number(value) };
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    throw new SessionProgressQueryError("`since` must be a cursor number or an ISO 8601 time.");
  }
  return { kind: "at", at };
}

export type SessionProgressOptions = {
  /** How many recent tool calls to show (default 10, max 50). */
  limit?: number;
  /** Only activity after this cursor or ISO time; from a previous call's `cursor`. */
  since?: string;
};

/**
 * One session's progress, or `null` when it doesn't exist/this member can't
 * read it. Same visibility as `getSession`.
 */
export async function getSessionProgress(
  id: string,
  userId: string,
  workspaceId: string | null,
  options: SessionProgressOptions = {}
): Promise<SessionProgress | null> {
  if (!isUuid(id)) return null;
  const since = parseProgressSince(options.since);
  const limit = Math.min(
    MAX_PROGRESS_LIMIT,
    Math.max(1, Math.trunc(options.limit ?? DEFAULT_PROGRESS_LIMIT))
  );

  return db().transaction(
    async (tx) => {
      const [s] = await tx
        .select()
        .from(sessions)
        .where(and(eq(sessions.id, id), inWorkspace(workspaceId), readableBy(userId)));
      if (!s) return null;

      const waiting =
        isManagerSessionKind(s.kind) && !s.archivedAt && !s.activeRun
          ? await hasPendingSubagents(tx, id)
          : false;

      const messageRows = await tx
        .select({ id: messages.id, tools: messages.tools })
        .from(messages)
        .where(and(eq(messages.sessionId, id), isNotNull(messages.tools)))
        .orderBy(asc(messages.position));
      const calls = toolCallsOf(
        messageRows.map((row) => ({ id: row.id, tools: row.tools ?? undefined }))
      );

      let cursor = s.lastSeq;
      let events: SessionProgress["events"];
      let changedToolIds: Set<string> | undefined;
      let sinceTruncated = false;
      let more = false;

      if (since) {
        const where =
          since.kind === "cursor"
            ? and(eq(sessionEvents.sessionId, id), gt(sessionEvents.seq, since.seq))
            : and(eq(sessionEvents.sessionId, id), gt(sessionEvents.at, since.at));
        const rows = await tx
          .select({ seq: sessionEvents.seq, at: sessionEvents.at, event: sessionEvents.event })
          .from(sessionEvents)
          .where(where)
          .orderBy(asc(sessionEvents.seq))
          .limit(RAW_EVENT_ROWS + 1);
        const fetchedMore = rows.length > RAW_EVENT_ROWS;
        const summarized = summarizeProgressEvents(
          rows.slice(0, RAW_EVENT_ROWS),
          MAX_PROGRESS_EVENTS
        );
        events = summarized.events;
        changedToolIds = summarized.changedToolIds;
        more = fetchedMore || summarized.more;
        // A cursor keystroke that doesn't start right after the cursor means
        // older events were trimmed from the log.
        if (since.kind === "cursor" && rows.length && rows[0].seq > since.seq + 1) {
          sinceTruncated = true;
        }
        if (summarized.processedSeq !== null) cursor = summarized.processedSeq;
        else if (since.kind === "cursor") cursor = Math.min(since.seq, s.lastSeq);
      }

      const summary = summarizeProgressTools(calls, {
        limit,
        ...(changedToolIds && !sinceTruncated ? { onlyIds: changedToolIds } : {}),
      });

      return {
        session: { ...toSessionSummary(s, waiting), kind: s.kind },
        cursor,
        toolCalls: summary.toolCalls,
        commits: summary.commits,
        tests: summary.tests,
        recentTools: summary.recentTools,
        ...(events && { events }),
        ...(sinceTruncated && { sinceTruncated: true }),
        ...(more && { more: true }),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" }
  );
}
