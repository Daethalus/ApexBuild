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

import { createDrafts, type Drafts } from "@/components/chat/drafts";
import { sessionsApi } from "@/lib/sessions/client";
import { recentQuery, recentSessions, type RecentView, useRecentView } from "@/lib/sessions/recent-view";
import { useLatestRead } from "@/lib/sessions/use-latest-read";
import { sessionOfPath } from "@/lib/workspaces/links";
import type { FileUIPart } from "ai";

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
  /** The same files as the composer had them, which get them back when the message doesn't go out. */
  files?: FileUIPart[];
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
   * What the sidebar shows of the user's sessions, of every workspace and the
   * director: the pinned ones, the last others that pass the filters of its
   * Recent group, and the one whose page is open. `null` until the first load
   * completes.
   */
  sessions: AccountSession[] | null;
  /** The filters changed, and `sessions` are still the ones read for the last ones. */
  outdated: boolean;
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
  /** What is written in the composers and not sent: see `useDraft`. */
  drafts: Drafts;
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

/** The sidebar's sessions, and the `recentQuery` they were read for, as JSON. */
type SidebarRead = { query: string; sessions: AccountSession[] };

/** The user's sessions, for the account's pages and every workspace's. */
export function SessionsProvider({ children }: { children: ReactNode }) {
  const { view } = useRecentView();
  const query = JSON.stringify(recentQuery(view));
  const { data, error, refresh, change: changeRead } = useLatestRead<SidebarRead>(
    async () => ({
      query,
      sessions: await sessionsApi.listSidebar(
        RECENT_SESSIONS_LIMIT,
        // The open page's session is read too, however old: its header shows the list's copy.
        sessionOfPath(window.location.pathname),
        recentQuery(view)
      ),
    }),
    "Failed to load sessions"
  );
  const sessions = data?.sessions ?? null;
  const outdated = data !== null && data.query !== query;
  const change = useCallback(
    (next: (prev: AccountSession[] | null) => AccountSession[] | null) =>
      changeRead((prev) => {
        const changed = next(prev?.sessions ?? null);
        return changed && { query: prev?.query ?? "", sessions: changed };
      }),
    [changeRead]
  );
  const [options, setOptions] = useState<Record<string, WorkspaceChatOptions>>({});
  const pending = useRef(new Map<string, PendingPrompt>());
  const [drafts] = useState(createDrafts);

  useEffect(() => {
    void refresh();
  }, [refresh, query]);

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
    // Another one takes its place among the recent ones, or it was too old for them.
    void refresh();
  }, [change, refresh]);

  const drop = useCallback((ids: string[]) => {
    const gone = new Set(ids);
    change((prev) => prev?.filter((s) => !gone.has(s.id)) ?? null);
    // Older ones take their places.
    void refresh();
  }, [change, refresh]);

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
      drafts.forget([id]);
      drop([id]);
    },
    [drafts, drop]
  );

  const deleteSessions = useCallback(
    async (ids: string[]) => {
      const count = await sessionsApi.removeMany(ids);
      drafts.forget(ids);
      drop(ids);
      return count;
    },
    [drafts, drop]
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
      outdated,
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
      drafts,
    }),
    [
      sessions,
      outdated,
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
      drafts,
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
 * "Recent", of those its filters leave and in its order. Everything else — and
 * the pinned sessions' place in the full order — is on the all-sessions screen
 * (`/sessions/all`).
 */
export function sidebarSessions(list: AccountSession[], view: RecentView) {
  return {
    pinned: sortSessions(list).filter((s) => s.pinnedAt),
    recent: recentSessions(list, view, RECENT_SESSIONS_LIMIT),
  };
}
