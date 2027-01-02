// Loading and following one session, whatever its kind: the snapshot, its event
// stream, and the actions that change it. `ChatScreen` renders it.
import type { ChatStatus } from "ai";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { type PendingPrompt, useSessions } from "@/components/sessions/sessions-provider";
import { ApiError, sessionsApi } from "@/lib/sessions/client";
import { applySessionEvent, type SessionState } from "@/lib/sessions/reducer";
import type { FileAttachment } from "@apex/protocol/files";
import type { SessionRepository } from "@apex/protocol/git";
import {
  type AccountSessionDetail,
  type ChatMessage,
  type ChatRequest,
  DEFAULT_SESSION_AUTONOMY,
  isTerminalRunStatus,
  type RunStatus,
  type SessionAutonomy,
  type SessionEventEnvelope,
  type SessionKind,
  type StartRunResponse,
  type WorkspaceRef,
} from "@apex/protocol/sessions";

import { usePullRequests } from "./use-pull-requests";

export const newMessageId = () => `msg-${crypto.randomUUID()}`;

/** Delay before reloading after the event stream failed for good. */
const STREAM_FAILURE_RETRY_MS = 2_000;

const EMPTY_SESSION: SessionState = {
  title: "New session",
  updatedAt: new Date(0).toISOString(),
  messages: [],
  agent: null,
  activeRun: null,
  agentId: null,
  runs: [],
  subagents: [],
  queued: [],
};

const userMessage = (id: string, text: string, attachments?: FileAttachment[]): ChatMessage => ({
  id,
  role: "user",
  sentAt: new Date().toISOString(),
  versions: [text],
  attachments,
});

export type LoadState = "loading" | "ready" | "not-found" | "error";

/** What a session is, next to its conversation. */
export type SessionMeta = Pick<
  AccountSessionDetail,
  "kind" | "parent" | "task" | "readOnly" | "archivedAt" | "pinnedAt"
> & {
  /** `null` for a director session. */
  workspace: WorkspaceRef | null;
};

/** Replace a repository in a session's list, or append it (its event may come first). */
function withRepository(
  repositories: SessionRepository[],
  repository: SessionRepository
): SessionRepository[] {
  return repositories.some((r) => r.id === repository.id)
    ? repositories.map((r) => (r.id === repository.id ? repository : r))
    : [...repositories, repository];
}

/**
 * The session `chatId` names, or the draft of a new one (`null`).
 *
 * Its state is loaded as a snapshot, then kept current by applying the
 * session's event stream with the same reducer the server uses.
 */
export function useChatSession(
  chatId: string | null,
  {
    onUnsent,
  }: {
    /** A first prompt handed over from "New session" didn't go out. Stable. */
    onUnsent: (prompt: PendingPrompt) => void;
  }
) {
  const { sessions, refresh, pinSession, takePrompt, peekPrompt, drafts } = useSessions();

  // A first prompt handed over from "New session" is shown (with its pending
  // reply) straight away, so the composer doesn't flash back to idle and the
  // message doesn't disappear while the session loads.
  const [handoff] = useState(() => (chatId ? peekPrompt(chatId) : undefined));
  const [session, setSession] = useState<SessionState | null>(() => {
    if (!chatId) return EMPTY_SESSION;
    if (!handoff) return null;
    return {
      ...EMPTY_SESSION,
      title: "",
      messages: [
        userMessage(handoff.messageId ?? newMessageId(), handoff.text, handoff.attachments),
      ],
      autonomy: handoff.session?.autonomy,
    };
  });
  const [loadState, setLoadState] = useState<LoadState>(chatId ? "loading" : "ready");
  const [loaded, setLoaded] = useState<SessionMeta | null>(null);
  const [repositories, setRepositories] = useState<SessionRepository[]>([]);
  /** Bumped to reload the snapshot and resubscribe (after a `reset`). */
  const [reloadKey, setReloadKey] = useState(0);
  const [connected, setConnected] = useState(true);
  /** A start-run request is in flight. */
  const [submitting, setSubmitting] = useState(!!handoff);
  const [error, setError] = useState<string | null>(null);
  /** The failed run `error` is about, if it is: a later run that ends well takes it back. */
  const runErrorRef = useRef<string | null>(null);
  const runEnded = useCallback((run: { status: RunStatus; error?: string | null }) => {
    const previous = runErrorRef.current;
    if (run.status === "failed") {
      runErrorRef.current = run.error ?? "The reply failed.";
      setError(runErrorRef.current);
    } else if (previous !== null) {
      runErrorRef.current = null;
      setError((shown) => (shown === previous ? null : shown));
    }
  }, []);
  /** A restore request from the archived banner is in flight. */
  const [restoring, setRestoring] = useState(false);
  /** A pin or unpin request from the session header is in flight. */
  const [pinning, setPinning] = useState(false);
  /** The queued message a request is in flight for. */
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [savingAutonomy, setSavingAutonomy] = useState(false);

  // The sidebar's copy, which a session opened from Settings → Archived
  // sessions, a task or a transcript doesn't have.
  const listed = chatId ? sessions?.find((c) => c.id === chatId) : undefined;
  // Until the session loads, its row says what it is.
  const known = handoff?.session ?? listed;
  const meta: SessionMeta | null = loaded ?? known ?? null;
  const kind: SessionKind | null = meta?.kind ?? null;

  const activeRun = session?.activeRun ?? null;
  const lastMessage = session?.messages.at(-1);
  // "submitted" until the reply appears, then "streaming" until the run ends.
  // The reply finishing and the run ending arrive as separate events, so this
  // must not depend on the reply's own `streaming` flag, or the gap between
  // them flashes the spinner and "Thinking...". Queued messages are not in the
  // conversation yet, so they can't be the last message here.
  const status: ChatStatus =
    activeRun || submitting
      ? lastMessage?.role === "assistant"
        ? "streaming"
        : "submitted"
      : "ready";

  // Incoming events are batched and applied once per animation frame, so a
  // fast token stream doesn't re-render the conversation for every delta.
  const queueRef = useRef<SessionEventEnvelope[]>([]);
  const frameRef = useRef<number | null>(null);
  const lastSeqRef = useRef(0);
  /** Runs that ended: the answer to the request that started one can come after its last event. */
  const finishedRunsRef = useRef(new Set<string>());
  /** Events waiting to be shown change the sidebar's list. */
  const listChangedRef = useRef(false);
  /** Subagents whose first (queued) event was already seen, for the list refresh. */
  const subagentIdsRef = useRef(new Set<string>());
  /** Runs whose repositories were already re-read for a status. */
  const gitCheckedRef = useRef(new Set<string>());

  useEffect(
    () => () => {
      // Hiding the page runs this too (`@/router/keep-alive`) and keeps the ref: a
      // cancelled frame left in it would keep every later event from being shown.
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    },
    []
  );

  // The router (`@/router/keep-alive`) hides pages with <Activity> instead of
  // unmounting them, so this state survives navigation. Once "New session"
  // has handed its prompt to the new session's page, clear the hand-off state
  // so coming back starts empty instead of stuck on the old prompt.
  useLayoutEffect(() => {
    if (chatId) return;
    return () => {
      setSession(EMPTY_SESSION);
      setSubmitting(false);
      setError(null);
    };
  }, [chatId]);

  const putRepository = useCallback(
    (repository: SessionRepository) =>
      setRepositories((prev) => withRepository(prev, repository)),
    []
  );

  /**
   * Ask the server to start a run (or, while one works, to queue the message);
   * the reply itself arrives as events.
   */
  const requestRun = useCallback(
    async (sessionId: string, body: ChatRequest): Promise<StartRunResponse | null> => {
      setError(null);
      setSubmitting(true);
      try {
        const result = await sessionsApi.startRun(sessionId, body);
        if (result.run) {
          const run = result.run;
          // The `run-updated` event usually beats this response; if it didn't,
          // show the run as active until it arrives.
          setSession((prev) =>
            prev && !prev.activeRun && !finishedRunsRef.current.has(run.id)
              ? { ...prev, activeRun: run }
              : prev
          );
        }
        // Sending a message in an archived session unarchives it on the server.
        setLoaded((meta) => (meta?.archivedAt ? { ...meta, archivedAt: null } : meta));
        return result;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to send the message");
        return null;
      } finally {
        setSubmitting(false);
      }
    },
    []
  );

  /**
   * Send the user's message: it starts a run. While one works, it waits in the
   * session's queue, or goes to the agent that is replying (`now`). Resolves to
   * whether it went out.
   */
  const startTurn = useCallback(
    async (sessionId: string, prompt: PendingPrompt, now = false) => {
      const id = prompt.messageId ?? newMessageId();
      const result = await requestRun(sessionId, {
        message: prompt.text,
        messageId: id,
        agentId: prompt.agentId,
        attachments: prompt.attachments?.map((file) => file.id),
        ...(now && { steer: true }),
      });
      if (!result) return false;
      if (result.run) {
        // Show the message straight away rather than waiting for its own
        // event; `message-added` replaces it by id. A queued message arrives
        // in the queue instead, which the `queue-updated` event carries.
        setSession(
          (prev) =>
            prev && {
              ...prev,
              messages: prev.messages.some((m) => m.id === id)
                ? prev.messages
                : [...prev.messages, userMessage(id, prompt.text, prompt.attachments)],
            }
        );
      }
      return true;
    },
    [requestRun]
  );

  // Load the snapshot, follow its event stream, and send the first prompt if
  // it came from "New session". Leaving the page only closes the stream: the
  // run keeps going on the server and is picked up again on return.
  useEffect(() => {
    if (!chatId) return;
    let cancelled = false;
    let close = () => {};
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** Only a manager's or subagent's session works in repositories. */
    let hasRepositories = false;

    const flush = () => {
      frameRef.current = null;
      const batch = queueRef.current;
      queueRef.current = [];
      if (batch.length) setSession((prev) => prev && batch.reduce(applySessionEvent, prev));
      // Once, however many there are: a tab shown again gets all it missed.
      if (listChangedRef.current) void refresh();
      listChangedRef.current = false;
    };

    const reloadRepositories = () => {
      if (!hasRepositories) return;
      sessionsApi.get(chatId).then(
        (detail) => {
          if (!cancelled) setRepositories(detail.repositories ?? []);
        },
        () => {} // Keep the current list; the next change or a reload has it.
      );
    };

    const onEvent = (event: SessionEventEnvelope) => {
      if (event.seq <= lastSeqRef.current) return;
      lastSeqRef.current = event.seq;
      queueRef.current.push(event);
      frameRef.current ??= requestAnimationFrame(flush);

      switch (event.type) {
        case "repository-updated":
          // A pull request was opened or merged (possibly in another tab):
          // repositories have their own events, outside the chat state.
          putRepository(event.repository);
          break;

        case "run-updated": {
          const { run } = event;
          // The runner reports the branches it works on while it runs, and
          // pushing has no event of its own: re-read the repositories once per
          // status, which covers both the first clone and the push that ends a
          // turn.
          const key = `${run.id}:${run.status}`;
          if (!gitCheckedRef.current.has(key)) {
            gitCheckedRef.current.add(key);
            reloadRepositories();
          }
          if (isTerminalRunStatus(run.status)) {
            finishedRunsRef.current.add(run.id);
            runEnded(run);
            // The status icon and the sidebar's order change.
            listChangedRef.current = true;
          } else if (run.status === "queued") {
            // A wake run is queued when a subagent batch ends: that is when the
            // sidebar's "Waiting for subagents" icon must become the spinner.
            listChangedRef.current = true;
          }
          break;
        }

        case "subagent-updated":
          // A new batch appeared: the manager may be done while it works. The
          // progress mirror sends many updates, so only the first one refreshes
          // the sidebar (this is how a merge-conflict fixer shows as waiting).
          if (
            event.subagent.status === "queued" &&
            !subagentIdsRef.current.has(event.subagent.id)
          ) {
            subagentIdsRef.current.add(event.subagent.id);
            listChangedRef.current = true;
          }
          break;

        case "session-updated":
        // The queue moved the session's `updatedAt`, which orders the sidebar.
        case "queue-updated":
          listChangedRef.current = true;
          break;

        case "archive-updated": {
          // Archived or restored in another tab, or on another device.
          const { archivedAt } = event;
          setLoaded((meta) => meta && { ...meta, archivedAt });
          listChangedRef.current = true;
          break;
        }

        case "message-added":
          // Delivered without a wake run (auto-wake cap, no manager): the
          // session is no longer waiting for subagents.
          if (event.message.kind === "subagent-report") listChangedRef.current = true;
          break;
      }
    };

    const reload = () => setReloadKey((k) => k + 1);
    const gone = () => {
      drafts.forget([chatId]);
      setLoadState("not-found");
    };

    sessionsApi.get(chatId).then(
      (detail) => {
        if (cancelled) return;
        queueRef.current = [];
        lastSeqRef.current = detail.cursor;
        // The snapshot may already include subagents whose queued event was
        // sent before it; their first event doesn't need a list refresh.
        subagentIdsRef.current = new Set(detail.subagents.map((subagent) => subagent.id));
        hasRepositories = detail.kind !== "director";
        const { kind, parent, task, readOnly, archivedAt, pinnedAt, workspace } = detail;
        setLoaded({ kind, parent, task, readOnly, archivedAt, pinnedAt, workspace });
        setRepositories(detail.repositories ?? []);
        setSession({
          title: detail.title,
          updatedAt: detail.updatedAt,
          messages: detail.messages,
          agent: detail.agent,
          activeRun: detail.activeRun,
          agentId: detail.agentId,
          runs: detail.runs,
          subagents: detail.subagents,
          autonomy: detail.autonomy,
          queued: detail.queued ?? [],
        });
        // It may have failed while nobody was looking, e.g. with the server.
        if (!detail.activeRun && detail.lastRun) runEnded(detail.lastRun);
        setLoadState("ready");
        // The snapshot carries how the last run ended; re-read the list so a
        // turn that finished while the session was opening shows its icon.
        void refresh();
        close = sessionsApi.subscribe(chatId, detail.cursor, {
          onEvent,
          onReset: reload,
          onGone: gone,
          onFailed: () => {
            retryTimer = setTimeout(reload, STREAM_FAILURE_RETRY_MS);
          },
          onConnectionChange: setConnected,
        });

        const pending = takePrompt(chatId);
        if (pending) {
          void startTurn(chatId, pending).then((sent) => {
            if (!sent) onUnsent(pending);
          });
        }
      },
      (err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) gone();
        else setLoadState("error");
      }
    );
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      close();
    };
  }, [chatId, drafts, onUnsent, putRepository, refresh, reloadKey, runEnded, startTurn, takePrompt]);

  /** Load it again, after it couldn't be. */
  const retry = useCallback(() => {
    setLoadState("loading");
    setReloadKey((k) => k + 1);
  }, []);

  /** Stop the reply. Only a director's session has nothing else to stop. */
  const stop = useCallback(() => {
    if (!chatId || (kind !== "director" && !activeRun)) return;
    const stopped =
      kind === "director" ? sessionsApi.stop(chatId) : sessionsApi.cancelRun(activeRun!.id);
    stopped.catch((err) => {
      setError(err instanceof Error ? err.message : "Failed to stop the reply");
    });
  }, [activeRun, chatId, kind]);

  /** Put this archived session back in the sidebar. */
  const restoreArchived = useCallback(async () => {
    if (!chatId) return;
    setRestoring(true);
    try {
      await sessionsApi.setArchived(chatId, false);
      setLoaded((meta) => meta && { ...meta, archivedAt: null });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't restore the session.");
    } finally {
      setRestoring(false);
    }
  }, [chatId, refresh]);

  // The sidebar's copy wins (a pin from its menu updates it at once).
  const pinned = (listed ?? loaded)?.pinnedAt != null;

  /** Pin or unpin this session from the session header. */
  const togglePinned = useCallback(async () => {
    if (!chatId || pinning) return;
    setPinning(true);
    setError(null);
    try {
      await pinSession(chatId, !pinned);
      const pinnedAt = pinned ? null : new Date().toISOString();
      setLoaded((meta) => meta && { ...meta, pinnedAt });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't update the pin.");
    } finally {
      setPinning(false);
    }
  }, [chatId, pinSession, pinned, pinning]);

  /** Stop the manager run and every active subagent; pending results are suppressed. */
  const stopAll = useCallback(() => {
    if (!chatId || stoppingAll) return;
    setStoppingAll(true);
    sessionsApi
      .stop(chatId)
      // "Stop all" suppresses pending results, so the session stops waiting
      // for subagents without a run event to refresh the sidebar.
      .then(() => refresh())
      .catch((err) => {
        setError(err instanceof Error ? err.message : "Failed to stop the subagents");
      })
      .finally(() => setStoppingAll(false));
  }, [chatId, refresh, stoppingAll]);

  const cancelSubagent = useCallback(
    (subagentId: string) => {
      if (!chatId) return;
      sessionsApi.cancelSubagent(chatId, subagentId).catch((err) => {
        setError(err instanceof Error ? err.message : "Failed to cancel the subagent");
      });
    },
    [chatId]
  );

  /** Take a message back out of the queue before its turn starts. */
  const withdrawQueued = useCallback(
    async (messageId: string) => {
      if (!chatId) return;
      setQueueBusy(messageId);
      setError(null);
      try {
        await sessionsApi.withdrawQueued(chatId, messageId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to take the message back");
      } finally {
        setQueueBusy(null);
      }
    },
    [chatId]
  );

  /** Give queued messages to the agent that is replying, in this order. */
  const sendQueued = useCallback(
    async (messageIds: string[]) => {
      if (!chatId) return;
      setError(null);
      try {
        for (const messageId of messageIds) {
          setQueueBusy(messageId);
          await sessionsApi.sendQueued(chatId, messageId);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to send the message");
      } finally {
        setQueueBusy(null);
      }
    },
    [chatId]
  );

  const regenerate = async (agentId: string | undefined) => {
    if (status !== "ready" || !chatId) return;
    if (!session?.messages.some((m) => m.role === "user")) return;
    // Drop the old reply now, as the server will: otherwise it reads as the
    // new run's reply and the composer shows "streaming" before anything came.
    const last = session.messages.at(-1);
    const removed = last?.role === "assistant" ? last : null;
    if (removed) {
      setSession(
        (prev) => prev && { ...prev, messages: prev.messages.filter((m) => m.id !== removed.id) }
      );
    }
    const ok = await requestRun(chatId, { regenerate: true, agentId });
    if (!ok && removed) {
      setSession((prev) =>
        prev && !prev.messages.some((m) => m.id === removed.id)
          ? { ...prev, messages: [...prev.messages, removed] }
          : prev
      );
    }
  };

  const autonomy = session?.autonomy ?? DEFAULT_SESSION_AUTONOMY;

  /**
   * Change how much a director session may do without asking first. The
   * `autonomy-updated` event confirms it for every open tab.
   */
  const changeAutonomy = async (next: SessionAutonomy) => {
    if (!chatId || savingAutonomy || next === autonomy) return;
    setError(null);
    setSavingAutonomy(true);
    setSession((prev) => prev && { ...prev, autonomy: next });
    try {
      await sessionsApi.setAutonomy(chatId, next);
    } catch (err) {
      setSession((prev) => prev && { ...prev, autonomy });
      setError(err instanceof Error ? err.message : "Failed to change the autonomy level");
    } finally {
      setSavingAutonomy(false);
    }
  };

  /** Show the message a new session starts with, until its own page takes over. */
  const showDraft = useCallback((prompt: PendingPrompt | null) => {
    setSession(
      prompt
        ? {
            ...EMPTY_SESSION,
            messages: [userMessage(prompt.messageId!, prompt.text, prompt.attachments)],
          }
        : EMPTY_SESSION
    );
  }, []);

  return {
    /** The conversation; `null` until it loads. */
    session,
    /** What it is; `null` until known, and for a draft. */
    meta,
    title: listed?.title ?? session?.title ?? "",
    loadState,
    retry,
    connected,
    status,
    submitting,
    setSubmitting,
    error,
    setError,
    startTurn,
    showDraft,
    regenerate,
    stop,
    stopAll,
    stoppingAll,
    cancelSubagent,
    withdrawQueued,
    sendQueued,
    queueBusy,
    pinned,
    pinning,
    togglePinned,
    restoring,
    restoreArchived,
    autonomy,
    savingAutonomy,
    changeAutonomy,
    // The manager ended its turn while a subagent batch will wake it: the
    // sidebar list says so, and the header and panel badge must not call it done.
    // A task's or workflow's conversation isn't in that list: its subagents say so.
    waitingForSubagents:
      !activeRun &&
      (listed
        ? listed.waitingForSubagents === true
        : !!session?.subagents.some(({ status }) => status === "queued" || status === "running")),
    repositories,
    pullRequests: usePullRequests(chatId, putRepository),
    /** The manager the first message was written for. */
    handoffAgentId: handoff?.agentId ?? null,
  };
}

export type ChatSession = ReturnType<typeof useChatSession>;
