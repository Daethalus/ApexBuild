import { useCallback, useEffect, useRef, useState } from "react";

import { sessionsApi } from "@/lib/sessions/client";
import { applySessionEvent, type SessionState } from "@/lib/sessions/reducer";
import { ApiError } from "@/lib/api-client";
import type { SessionDetail, SessionEventEnvelope } from "@apex/protocol/sessions";

/** Delay before reloading after the event stream failed for good. */
const STREAM_FAILURE_RETRY_MS = 2_000;

export type LiveSessionLoad = "loading" | "ready" | "not-found" | "error";

/**
 * A session kept live: its snapshot, then its event stream applied with the
 * reducer the server uses, batched once per animation frame (as the session
 * page does). For pages that show a conversation without being the session
 * page, like a task's (docs/task-sessions.md). `onEvent` hears every new
 * event, for side effects such as re-reading what the agent changed.
 */
export function useLiveSession(
  workspace: string,
  sessionId: string | null,
  onEvent?: (event: SessionEventEnvelope) => void
) {
  const [session, setSession] = useState<SessionState | null>(null);
  const [detail, setDetail] = useState<Pick<SessionDetail, "kind" | "repositories"> | null>(null);
  const [loadState, setLoadState] = useState<LiveSessionLoad>("loading");
  const [connected, setConnected] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const queueRef = useRef<SessionEventEnvelope[]>([]);
  const frameRef = useRef<number | null>(null);
  const lastSeqRef = useRef(0);
  const onEventRef = useRef(onEvent);
  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  useEffect(
    () => () => {
      // Hiding the page runs this too (`@/router/keep-alive`) and keeps the ref: a
      // cancelled frame left in it would keep every later event from being shown.
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    },
    []
  );

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let close = () => {};
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const reload = () => setReloadKey((k) => k + 1);

    const flush = () => {
      frameRef.current = null;
      const batch = queueRef.current;
      queueRef.current = [];
      if (batch.length) setSession((prev) => prev && batch.reduce(applySessionEvent, prev));
    };

    sessionsApi.get(workspace, sessionId).then(
      (snapshot) => {
        if (cancelled) return;
        queueRef.current = [];
        lastSeqRef.current = snapshot.cursor;
        setSession({
          title: snapshot.title,
          updatedAt: snapshot.updatedAt,
          messages: snapshot.messages,
          agent: snapshot.agent,
          activeRun: snapshot.activeRun,
          agentId: snapshot.agentId,
          subagents: snapshot.subagents,
          queued: snapshot.queued ?? [],
        });
        setDetail({ kind: snapshot.kind, repositories: snapshot.repositories ?? [] });
        setLoadState("ready");
        close = sessionsApi.subscribe(workspace, sessionId, snapshot.cursor, {
          onEvent: (event) => {
            if (event.seq <= lastSeqRef.current) return;
            lastSeqRef.current = event.seq;
            queueRef.current.push(event);
            frameRef.current ??= requestAnimationFrame(flush);
            onEventRef.current?.(event);
          },
          onReset: reload,
          onGone: () => setLoadState("not-found"),
          onFailed: () => {
            retryTimer = setTimeout(reload, STREAM_FAILURE_RETRY_MS);
          },
          onConnectionChange: setConnected,
        });
      },
      (err) => {
        if (cancelled) return;
        setLoadState(err instanceof ApiError && err.status === 404 ? "not-found" : "error");
      }
    );
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      close();
    };
  }, [reloadKey, sessionId, workspace]);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);
  return { session, setSession, detail, loadState, connected, reload };
}
