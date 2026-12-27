import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { sessionsApi } from "@/lib/sessions/client";
import type { FileAttachment } from "@apex/protocol/files";
import type {
  AccountSession,
  ChatOptions,
  CreateAccountSessionRequest,
} from "@apex/protocol/sessions";

/** A first prompt typed on "New session", sent once the new session's page mounts. */
export type PendingPrompt = {
  text: string;
  /** Id of the optimistic user message, kept so the hand-off doesn't remount it. */
  messageId?: string;
  agentId?: string;
  /** Files uploaded already, so the session page doesn't upload them again. */
  attachments?: FileAttachment[];
  /** The session it starts, so its page is that kind's before the session loads. */
  session?: AccountSession;
};

/** What a workspace's composer offers. */
type WorkspaceChatOptions = {
  /** `null` until they first load. */
  options: ChatOptions | null;
  error: string | null;
};

const NO_OPTIONS: WorkspaceChatOptions = { options: null, error: null };

type SessionsContextValue = {
  /**
   * The user's sessions of every workspace, and the director's; `null` until
   * the first load completes.
   */
  sessions: AccountSession[] | null;
  error: string | null;
  refresh: () => Promise<void>;
  /** By workspace slug: agents of one are never offered for another. */
  options: Record<string, WorkspaceChatOptions>;
  refreshOptions: (workspace: string) => Promise<void>;
  createSession: (request: CreateAccountSessionRequest) => Promise<AccountSession>;
  /** Archive a session: it leaves the sidebar until it is restored in settings. */
  archiveSession: (id: string) => Promise<void>;
  /**
   * Archive many sessions at once (the all-sessions screen's selection).
   * Resolves with how many were archived.
   */
  archiveSessions: (ids: string[]) => Promise<number>;
  /** Pin a session above the sidebar's Recent group, or unpin it. */
  pinSession: (id: string, pinned: boolean) => Promise<void>;
  /** Permanently delete a session (the second option, after archiving). */
  deleteSession: (id: string) => Promise<void>;
  /** Permanently delete many sessions at once. Resolves with how many were deleted. */
  deleteSessions: (ids: string[]) => Promise<number>;
  queuePrompt: (sessionId: string, prompt: PendingPrompt) => void;
  takePrompt: (sessionId: string) => PendingPrompt | undefined;
  /** Like `takePrompt`, but leaves the prompt queued. */
  peekPrompt: (sessionId: string) => PendingPrompt | undefined;
};

const SessionsContext = createContext<SessionsContextValue | null>(null);

export function useSessions() {
  const ctx = useContext(SessionsContext);
  if (!ctx) throw new Error("useSessions must be used inside <SessionsProvider>");
  return ctx;
}

/**
 * What the composer offers in a workspace (`null`: nowhere, so nothing).
 * Read again each time the page is shown, so agents added or changed in Agents
 * meanwhile show up.
 */
export function useChatOptions(workspace: string | null): WorkspaceChatOptions {
  const { options, refreshOptions } = useSessions();
  useEffect(() => {
    if (workspace) void refreshOptions(workspace);
  }, [refreshOptions, workspace]);
  return (workspace && options[workspace]) || NO_OPTIONS;
}

/** The user's sessions, for the account's pages and every workspace's. */
export function SessionsProvider({ children }: { children: ReactNode }) {
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<Record<string, WorkspaceChatOptions>>({});
  const pending = useRef(new Map<string, PendingPrompt>());

  /**
   * The list is read often, and answers can arrive in another order than they
   * were asked for: one from before the last change here (an archive, a pin)
   * would undo it on the screen.
   */
  const reads = useRef({ started: 0, shown: 0, changes: 0 });
  const refresh = useCallback(async () => {
    const state = reads.current;
    for (;;) {
      const turn = ++state.started;
      const { changes } = state;
      let list: AccountSession[];
      try {
        list = await sessionsApi.list();
      } catch (err) {
        if (turn > state.shown) {
          setError(err instanceof Error ? err.message : "Failed to load sessions");
        }
        return;
      }
      if (turn < state.shown) return;
      if (changes === state.changes) {
        state.shown = turn;
        setSessions(list);
        setError(null);
        return;
      }
    }
  }, []);

  /** Show a change the server has made, without waiting for the next read. */
  const change = useCallback((next: (prev: AccountSession[] | null) => AccountSession[] | null) => {
    reads.current.changes += 1;
    setSessions(next);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const refreshOptions = useCallback(
    (workspace: string) =>
      sessionsApi.options(workspace).then(
        (loaded) =>
          setOptions((prev) => ({ ...prev, [workspace]: { options: loaded, error: null } })),
        (err) =>
          setOptions((prev) => ({
            ...prev,
            // Keep the last options that loaded, if any.
            [workspace]: {
              options: prev[workspace]?.options ?? null,
              error: err instanceof Error ? err.message : "Failed to load agents",
            },
          }))
      ),
    []
  );

  const createSession = useCallback(async (request: CreateAccountSessionRequest) => {
    const session = await sessionsApi.create(request);
    // A new session is unpinned: it goes below the pinned ones, not above.
    change((prev) => sortSessions([session, ...(prev ?? []).filter((s) => s.id !== session.id)]));
    return session;
  }, [change]);

  const pinSession = useCallback(async (id: string, pinned: boolean) => {
    await sessionsApi.setPinned(id, pinned);
    // Move the row now instead of waiting for the next refresh; the server
    // returns the same order, so the list doesn't move again.
    const pinnedAt = pinned ? new Date().toISOString() : null;
    change(
      (prev) => prev && sortSessions(prev.map((s) => (s.id === id ? { ...s, pinnedAt } : s)))
    );
  }, [change]);

  const drop = useCallback((ids: string[]) => {
    const gone = new Set(ids);
    change((prev) => prev?.filter((s) => !gone.has(s.id)) ?? null);
  }, [change]);

  const archiveSession = useCallback(
    async (id: string) => {
      await sessionsApi.setArchived(id, true);
      drop([id]);
    },
    [drop]
  );

  const archiveSessions = useCallback(
    async (ids: string[]) => {
      const count = await sessionsApi.archiveMany(ids);
      drop(ids);
      return count;
    },
    [drop]
  );

  const deleteSession = useCallback(
    async (id: string) => {
      await sessionsApi.remove(id);
      drop([id]);
    },
    [drop]
  );

  const deleteSessions = useCallback(
    async (ids: string[]) => {
      const count = await sessionsApi.removeMany(ids);
      drop(ids);
      return count;
    },
    [drop]
  );

  const queuePrompt = useCallback((id: string, prompt: PendingPrompt) => {
    pending.current.set(id, prompt);
  }, []);

  const takePrompt = useCallback((id: string) => {
    const prompt = pending.current.get(id);
    pending.current.delete(id);
    return prompt;
  }, []);

  const peekPrompt = useCallback((id: string) => pending.current.get(id), []);

  const value = useMemo(
    () => ({
      sessions,
      error,
      refresh,
      options,
      refreshOptions,
      createSession,
      archiveSession,
      archiveSessions,
      pinSession,
      deleteSession,
      deleteSessions,
      queuePrompt,
      takePrompt,
      peekPrompt,
    }),
    [
      sessions,
      error,
      refresh,
      options,
      refreshOptions,
      createSession,
      archiveSession,
      archiveSessions,
      pinSession,
      deleteSession,
      deleteSessions,
      queuePrompt,
      takePrompt,
      peekPrompt,
    ]
  );

  return <SessionsContext value={value}>{children}</SessionsContext>;
}

/**
 * The sidebar's order: pinned sessions first (most recently pinned first),
 * then everything else by the last change, newest first. Mirrors the server's
 * `sidebarOrder`, so a refresh doesn't reshuffle the list.
 */
export function sortSessions(list: AccountSession[]) {
  const pinnedTime = (s: AccountSession) => (s.pinnedAt ? Date.parse(s.pinnedAt) : 0);
  return [...list].sort((a, b) => {
    if (a.pinnedAt && b.pinnedAt) return pinnedTime(b) - pinnedTime(a);
    if (a.pinnedAt) return -1;
    if (b.pinnedAt) return 1;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

/** How many sessions the sidebar's "Recent" group lists; "View all" has the rest. */
export const RECENT_SESSIONS_LIMIT = 20;

/**
 * The sidebar's two lists, in display order: every pinned session under
 * "Pinned", then the last `RECENT_SESSIONS_LIMIT` unpinned ones under
 * "Recent". Everything else — and the pinned sessions' place in the full
 * order — is on the all-sessions screen (`/sessions/all`).
 */
export function sidebarSessions(list: AccountSession[]) {
  const ordered = sortSessions(list);
  return {
    pinned: ordered.filter((s) => s.pinnedAt),
    recent: ordered.filter((s) => !s.pinnedAt).slice(0, RECENT_SESSIONS_LIMIT),
  };
}
