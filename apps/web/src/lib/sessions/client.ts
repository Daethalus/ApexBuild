// Browser-side client for the user's sessions, of every workspace and the
// director: `/api/sessions` (docs/architecture.md §11.4).
import { ApiError, reportNotFound, request } from "@/lib/api-client";
import { workspaceApi } from "@/lib/workspaces/links";
import type { UploadFileResponse } from "@apex/protocol/files";
import type {
  AccountSession,
  AccountSessionDetail,
  AccountSessionPatch,
  AccountSessionsResponse,
  BulkSessionsAction,
  BulkSessionsResponse,
  ChatOptions,
  ChatRequest,
  CreateAccountSessionRequest,
  CreatePullRequestResponse,
  MergePullRequestResponse,
  RecentSessionsQuery,
  RunInfo,
  SessionAutonomy,
  SessionEventEnvelope,
  SendQueuedResponse,
  StartRunResponse,
} from "@apex/protocol/sessions";

export { ApiError } from "@/lib/api-client";

const SESSIONS = "/api/sessions";

const sessionUrl = (id: string) => `${SESSIONS}/${encodeURIComponent(id)}`;

/**
 * How long a hidden tab keeps its event stream: switching to another tab and
 * back costs nothing. Longer would hold up a quickly opened seventh tab.
 */
const HIDDEN_STREAM_MS = 5_000;

/** Sessions per bulk request, so a whole-selection action stays a few quick calls. */
const BULK_CHUNK = 100;

/** `POST /sessions/bulk` in chunks; resolves with how many sessions changed. */
async function bulkSessions(action: BulkSessionsAction, ids: string[]) {
  let count = 0;
  for (let i = 0; i < ids.length; i += BULK_CHUNK) {
    const response = await request<BulkSessionsResponse>(`${SESSIONS}/bulk`, {
      method: "POST",
      body: JSON.stringify({ action, ids: ids.slice(i, i + BULK_CHUNK) }),
    });
    count += response.count;
  }
  return count;
}

const patch = (id: string, body: AccountSessionPatch) =>
  request<void>(sessionUrl(id), { method: "PATCH", body: JSON.stringify(body) });

/** Browser URL of a file's content. `download`: always a download, never shown inline. */
export const fileUrl = (id: string, options?: { download?: boolean }) =>
  `/api/files/${encodeURIComponent(id)}${options?.download ? "?download=1" : ""}`;

export const sessionsApi = {
  /** What the sidebar shows: the pinned sessions, the last `recent` others `query` leaves, and the `open` one. */
  listSidebar: (recent: number, open: string | null, query: RecentSessionsQuery) => {
    const params = new URLSearchParams({ recent: String(recent), ...(open && { open }) });
    for (const [name, value] of Object.entries(query)) params.set(name, String(value));
    return request<AccountSessionsResponse>(`${SESSIONS}?${params}`).then((r) => r.sessions);
  },

  /**
   * The first `limit` of the user's chats and director sessions, by last
   * change, and how many there are. `of`: only a workspace's, by its slug, or
   * the `director`'s.
   */
  listAll: (limit: number, of: string | null) =>
    request<AccountSessionsResponse>(
      `${SESSIONS}?limit=${limit}${of ? `&workspace=${encodeURIComponent(of)}` : ""}`
    ).then(({ sessions, total = sessions.length }) => ({ sessions, total })),

  /** The archived ones, most recently archived first. */
  listArchived: () =>
    request<AccountSessionsResponse>(`${SESSIONS}?archived=true`).then((r) => r.sessions),

  get: (id: string) =>
    request<{ session: AccountSessionDetail }>(sessionUrl(id)).then((r) => r.session),

  create: (body: CreateAccountSessionRequest) =>
    request<{ session: AccountSession }>(SESSIONS, {
      method: "POST",
      body: JSON.stringify(body),
    }).then((r) => r.session),

  /**
   * Archive the session: it leaves the sidebar and moves to Settings →
   * Archived sessions, or put it back. `remove` deletes it for good instead.
   */
  setArchived: (id: string, archived: boolean) => patch(id, { archived }),

  /** Pin the session above the sidebar's Recent group, or unpin it. */
  setPinned: (id: string, pinned: boolean) => patch(id, { pinned }),

  /** Change how much a director session may do without asking first. */
  setAutonomy: (id: string, autonomy: SessionAutonomy) => patch(id, { autonomy }),

  /** Permanently delete the session. Archiving is the reversible option. */
  remove: (id: string) => request<void>(sessionUrl(id), { method: "DELETE" }),

  /**
   * Archive many sessions at once, for the all-sessions screen's selection.
   * Resolves with how many were archived; `removeMany` deletes for good.
   */
  archiveMany: (ids: string[]) => bulkSessions("archive", ids),

  /** Permanently delete many sessions at once; `archiveMany` is reversible. */
  removeMany: (ids: string[]) => bulkSessions("delete", ids),

  /** What a workspace's composer offers: the user's managers there, and what may be attached. */
  options: (workspace: string) =>
    request<ChatOptions>(workspaceApi(workspace, "/chat/options")),

  /**
   * Send a message or regenerate. Returns as soon as the run is queued (or,
   * when another run is working, as soon as the message is queued behind it, or
   * on its way to the run's agent with `steer`); the reply arrives on the session's event stream (see `subscribe`). A director
   * session doesn't queue: it answers 409 while a run works.
   */
  startRun: (id: string, body: ChatRequest) =>
    request<StartRunResponse>(`${sessionUrl(id)}/runs`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /** Give a queued message to the agent that is replying now, instead of after its reply. */
  sendQueued: (id: string, messageId: string) =>
    request<SendQueuedResponse>(`${sessionUrl(id)}/queue/${encodeURIComponent(messageId)}`, {
      method: "POST",
    }).then((r) => r.queued),

  /** Take a message back out of the session's queue before its turn starts. */
  withdrawQueued: (id: string, messageId: string) =>
    request<void>(
      `${sessionUrl(id)}/queue/${encodeURIComponent(messageId)}`,
      { method: "DELETE" }
    ),

  cancelRun: (runId: string) =>
    request<{ run: RunInfo }>(
      `/api/runs/${encodeURIComponent(runId)}/cancel`,
      { method: "POST" }
    ).then((r) => r.run),

  /** "Stop all": the active manager run and every active subagent. */
  stop: (id: string) =>
    request<void>(`${sessionUrl(id)}/stop`, { method: "POST" }),

  /** Ask one subagent of a session to stop. */
  cancelSubagent: (id: string, subagentId: string) =>
    request<{ title: string }>(
      `${sessionUrl(id)}/subagents/${encodeURIComponent(subagentId)}/cancel`,
      { method: "POST" }
    ),

  /**
   * Upload one file to the session; the returned metadata goes on the message.
   * `name` is the file's name (the server sanitizes it). 413: larger than
   * `ChatOptions.files.maxBytes`. The body is the raw file, so this can't use
   * `request` (which sends JSON).
   */
  uploadFile: async (
    sessionId: string,
    file: Blob,
    name: string,
    signal?: AbortSignal
  ) => {
    const res = await fetch(
      `${sessionUrl(sessionId)}/files?name=${encodeURIComponent(name)}`,
      {
        method: "POST",
        body: file,
        headers: { "Content-Type": file.type || "application/octet-stream" },
        signal,
      }
    );
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new ApiError(data?.error ?? res.statusText, res.status);
    }
    return ((await res.json()) as UploadFileResponse).file;
  },

  /**
   * Open a pull request from one of the session's branches through the GitHub
   * API. Returns as soon as it exists; the panel follows
   * `repository-updated` events for its state.
   */
  createPullRequest: (id: string, repositoryId?: string) =>
    request<CreatePullRequestResponse>(`${sessionUrl(id)}/pull-requests`, {
      method: "POST",
      body: JSON.stringify({ repositoryId }),
    }).then((r) => r.repository),

  /**
   * Merge the session's pull request. `conflict: true` means GitHub refused for
   * conflicts: a subagent of the session now resolves them, and merging again
   * when it finishes completes the merge.
   */
  mergePullRequest: (id: string, repositoryId?: string) =>
    request<MergePullRequestResponse>(
      `${sessionUrl(id)}/pull-requests/merge`,
      { method: "POST", body: JSON.stringify({ repositoryId }) }
    ),

  /**
   * Follow a session's events starting after `cursor` (from `get`). The
   * browser reconnects on its own after network drops and resumes from the
   * last event it received. Returns a function that closes the stream.
   *
   * Over HTTP/1.1 a browser has six connections per server, for all its tabs
   * together, and a stream holds one. So a hidden tab closes it, and continues
   * after the last event it got when it is shown again.
   */
  subscribe(
    id: string,
    cursor: number,
    handlers: {
      onEvent: (event: SessionEventEnvelope) => void;
      /** The cursor is no longer available: reload the snapshot, then resubscribe. */
      onReset: () => void;
      /** The session no longer exists. */
      onGone: () => void;
      /** The stream failed and the browser gave up retrying (e.g. HTTP 500). */
      onFailed: () => void;
      /** `true` while connected, `false` while the browser is reconnecting. */
      onConnectionChange?: (connected: boolean) => void;
    }
  ) {
    let last = cursor;
    let source: EventSource | null = null;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;

    const open = () => {
      const opened = new EventSource(`${sessionUrl(id)}/events?after=${last}`);
      source = opened;
      opened.onopen = () => handlers.onConnectionChange?.(true);
      opened.onmessage = (message) => {
        let event: SessionEventEnvelope;
        try {
          event = JSON.parse(message.data);
        } catch {
          return; // Skip a malformed event rather than dropping the stream.
        }
        last = event.seq;
        handlers.onEvent(event);
      };
      opened.addEventListener("reset", () => {
        close();
        handlers.onReset();
      });
      opened.addEventListener("gone", () => {
        close();
        reportNotFound(sessionUrl(id));
        handlers.onGone();
      });
      opened.onerror = () => {
        // CONNECTING: the browser is retrying by itself. CLOSED: the server
        // refused the stream (non-200 response) and won't retry.
        handlers.onConnectionChange?.(false);
        if (opened.readyState !== EventSource.CLOSED) return;
        close();
        handlers.onFailed();
      };
    };
    const onVisibility = () => {
      clearTimeout(hiddenTimer);
      if (!document.hidden) {
        if (!source) open();
      } else if (source) {
        hiddenTimer = setTimeout(() => {
          source?.close();
          source = null;
          // Closed on purpose: the tab doesn't come back "reconnecting".
          handlers.onConnectionChange?.(true);
        }, HIDDEN_STREAM_MS);
      }
    };
    const close = () => {
      clearTimeout(hiddenTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      source?.close();
    };
    document.addEventListener("visibilitychange", onVisibility);
    if (!document.hidden) open();
    return close;
  },
};
