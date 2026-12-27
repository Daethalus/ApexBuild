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
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { FileAttachment } from "@apex/protocol/files";
import type { ChatOptions, SessionSummary } from "@apex/protocol/sessions";

/** A first prompt typed on "New session", sent once the new session's page mounts. */
export type PendingPrompt = {
  text: string;
  /** Id of the optimistic user message, kept so the hand-off doesn't remount it. */
  messageId?: string;
  agentId?: string;
  /** Files uploaded already, so the session page doesn't upload them again. */
  attachments?: FileAttachment[];
};

type SessionsContextValue = {
  /** `null` until the first load completes. */
  sessions: SessionSummary[] | null;
  error: string | null;
  /** Composer options (manager agents); `null` until `refreshOptions` first succeeds. */
  options: ChatOptions | null;
  optionsError: string | null;
  refresh: () => Promise<void>;
  /** Reload the composer options, e.g. when a chat screen is shown after editing agents. */
  refreshOptions: () => Promise<void>;
  createSession: (title?: string) => Promise<SessionSummary>;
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

export function SessionsProvider({ children }: { children: ReactNode }) {
  // The workspace the URL names: every session request carries it.
  const workspace = useWorkspaceSlug();
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [options, setOptions] = useState<ChatOptions | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(new Map<string, PendingPrompt>());

  const refresh = useCallback(async () => {
    try {
      setSessions(await sessionsApi.list(workspace));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load sessions");
    }
  }, [workspace]);

  const refreshOptions = useCallback(async () => {
    try {
      setOptions(await sessionsApi.options(workspace));
      setOptionsError(null);
    } catch (err) {
      // Keep the last options that loaded, if any.
      setOptionsError(err instanceof Error ? err.message : "Failed to load agents");
    }
  }, [workspace]);

  useEffect(() => {
    let cancelled = false;
    sessionsApi.list(workspace).then(
      (list) => {
        if (!cancelled) setSessions(list);
      },
      (err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load sessions");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  const createSession = useCallback(
    async (title?: string) => {
      const session = await sessionsApi.create(workspace, title);
      // A new session is unpinned: it goes below the pinned ones, not above.
      setSessions((prev) => sortSessions([session, ...(prev ?? [])]));
      return session;
    },
    [workspace]
  );

  const pinSession = useCallback(
    async (id: string, pinned: boolean) => {
      await (pinned ? sessionsApi.pin(workspace, id) : sessionsApi.unpin(workspace, id));
      // Move the row now instead of waiting for the next refresh; the server
      // returns the same order, so the list doesn't move again.
      setSessions((prev) =>
        prev
          ? sortSessions(
              prev.map((s) =>
                s.id === id
                  ? { ...s, pinnedAt: pinned ? new Date().toISOString() : null }
                  : s
              )
            )
          : null
      );
    },
    [workspace]
  );

  const archiveSession = useCallback(
    async (id: string) => {
      await sessionsApi.archive(workspace, id);
      setSessions((prev) => prev?.filter((s) => s.id !== id) ?? null);
    },
    [workspace]
  );

  const archiveSessions = useCallback(
    async (ids: string[]) => {
      const count = await sessionsApi.archiveMany(workspace, ids);
      const archived = new Set(ids);
      setSessions((prev) => prev?.filter((s) => !archived.has(s.id)) ?? null);
      return count;
    },
    [workspace]
  );

  const deleteSession = useCallback(
    async (id: string) => {
      await sessionsApi.remove(workspace, id);
      setSessions((prev) => prev?.filter((s) => s.id !== id) ?? null);
    },
    [workspace]
  );

  const deleteSessions = useCallback(
    async (ids: string[]) => {
      const count = await sessionsApi.removeMany(workspace, ids);
      const removed = new Set(ids);
      setSessions((prev) => prev?.filter((s) => !removed.has(s.id)) ?? null);
      return count;
    },
    [workspace]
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
      options,
      optionsError,
      refresh,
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
      options,
      optionsError,
      refresh,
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

  return <SessionsContext.Provider value={value}>{children}</SessionsContext.Provider>;
}

/**
 * The sidebar's order: pinned sessions first (most recently pinned first),
 * then everything else by the last change, newest first. Mirrors the server's
 * `sidebarOrder`, so a refresh doesn't reshuffle the list.
 */
export function sortSessions(list: SessionSummary[]) {
  const pinnedTime = (s: SessionSummary) => (s.pinnedAt ? Date.parse(s.pinnedAt) : 0);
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
export function sidebarSessions(list: SessionSummary[]) {
  const ordered = sortSessions(list);
  return {
    pinned: ordered.filter((s) => s.pinnedAt),
    recent: ordered.filter((s) => !s.pinnedAt).slice(0, RECENT_SESSIONS_LIMIT),
  };
}
