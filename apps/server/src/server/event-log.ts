// Live tail of a session's event log, for the SSE endpoint: replays the events
// after a cursor from Postgres, then follows new ones as they are committed.
// `session:<id>` signals (see `./signals`) say when to read again; the events
// themselves always come from the `session_events` table, in seq order.
import { and, asc, eq, gt } from "drizzle-orm";

import type { SessionEventEnvelope } from "@apex/protocol/sessions";

import { db } from "./db/index.ts";
import { sessionEvents, sessions } from "./db/schema.ts";
import { watch } from "./signals.ts";
import { isSessionId } from "./sessions-store.ts";

/** Events read per query while catching up. */
const PAGE_SIZE = 500;

export type EndReason =
  /** The session was deleted (or never existed). */
  | "gone"
  /** The cursor is no longer available: older than the retained log, or ahead of it. */
  | "reset"
  /** Reading the log failed; reconnecting may help. */
  | "error";

export type LogListener = {
  onEvent: (event: SessionEventEnvelope) => void;
  /** Called at most once. No events follow. */
  onEnd: (reason: EndReason) => void;
};

/**
 * Deliver every event after `afterSeq`, in order and without gaps, then each
 * new one as it is appended, until `onEnd` fires or the returned function is
 * called.
 */
export async function subscribe(
  sessionId: string,
  afterSeq: number,
  listener: LogListener
): Promise<() => void> {
  let cursor = afterSeq;
  let ended = false;
  let reading = false;
  let readAgain = false;
  let unwatch = () => {};

  const end = (reason: EndReason) => {
    if (ended) return;
    ended = true;
    unwatch();
    listener.onEnd(reason);
  };

  /** Deliver everything after `cursor`. Returns once up to date. */
  const catchUp = async () => {
    while (!ended) {
      const rows = await db()
        .select()
        .from(sessionEvents)
        .where(and(eq(sessionEvents.sessionId, sessionId), gt(sessionEvents.seq, cursor)))
        .orderBy(asc(sessionEvents.seq))
        .limit(PAGE_SIZE);
      if (!rows.length) {
        const [session] = await db()
          .select({ lastSeq: sessions.lastSeq })
          .from(sessions)
          .where(eq(sessions.id, sessionId));
        if (!session) return end("gone");
        if (cursor > session.lastSeq) return end("reset");
        return;
      }
      // Seqs have no gaps, so a missing first event was trimmed from the log.
      if (rows[0].seq !== cursor + 1) return end("reset");
      for (const row of rows) {
        if (ended) return;
        listener.onEvent({
          ...row.event,
          seq: row.seq,
          at: row.at.toISOString(),
          ...(row.runId && { runId: row.runId }),
        });
        cursor = row.seq;
      }
      if (rows.length < PAGE_SIZE) return;
    }
  };

  /** Read until up to date. A signal that comes in meanwhile means one more pass. */
  const read = async () => {
    if (reading) {
      readAgain = true;
      return;
    }
    reading = true;
    try {
      do {
        readAgain = false;
        await catchUp();
      } while (readAgain && !ended);
    } catch (err) {
      console.error(`[event-log] Reading session ${sessionId} failed:`, err);
      end("error");
    } finally {
      reading = false;
    }
  };

  if (!isSessionId(sessionId)) {
    end("gone");
    return () => {};
  }
  try {
    // Watch first, then read: a change committed after the read starts is
    // signalled, one committed before it is in what the read returns.
    unwatch = await watch(`session:${sessionId}`, {
      onSignal: (type) => (type === "deleted" ? end("gone") : void read()),
      onResync: () => void read(),
    });
  } catch (err) {
    console.error("[event-log] Listening for session events failed:", err);
    end("error");
    return () => {};
  }
  if (ended) {
    unwatch(); // Deleted while we were starting to listen.
    return () => {};
  }
  void read();
  return () => {
    ended = true;
    unwatch();
  };
}
