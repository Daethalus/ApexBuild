// Browser-side client for the workspace's sessions: `/api/workspaces/{slug}/sessions`.
import { ApiError, request } from "@/lib/api-client";
import { workspaceApi } from "@/lib/workspaces/links";
import type { UploadFileResponse } from "@apex/protocol/files";
import type {
  BulkSessionsAction,
  BulkSessionsResponse,
  ChatOptions,
  ChatRequest,
  CreatePullRequestResponse,
  MergePullRequestResponse,
  RunInfo,
  SessionDetail,
  SessionEventEnvelope,
  SessionSummary,
  StartRunResponse,
} from "@apex/protocol/sessions";

export { ApiError } from "@/lib/api-client";

const sessionUrl = (workspace: string, id: string) =>
  workspaceApi(workspace, `/sessions/${encodeURIComponent(id)}`);

/** Sessions per bulk request, so a whole-selection action stays a few quick calls. */
const BULK_CHUNK = 100;

/** `POST /sessions/bulk` in chunks; resolves with how many sessions changed. */
async function bulkSessions(workspace: string, action: BulkSessionsAction, ids: string[]) {
  let count = 0;
  for (let i = 0; i < ids.length; i += BULK_CHUNK) {
    const response = await request<BulkSessionsResponse>(
      workspaceApi(workspace, "/sessions/bulk"),
      {
        method: "POST",
        body: JSON.stringify({ action, ids: ids.slice(i, i + BULK_CHUNK) }),
      }
    );
    count += response.count;
  }
  return count;
}

export const sessionsApi = {
  list: (workspace: string) =>
    request<{ sessions: SessionSummary[] }>(workspaceApi(workspace, "/sessions")).then(
      (r) => r.sessions
    ),

  /** This user's archived sessions, most recently archived first. */
  listArchived: (workspace: string) =>
    request<{ sessions: SessionSummary[] }>(
      workspaceApi(workspace, "/sessions/archived")
    ).then((r) => r.sessions),

  get: (workspace: string, id: string) =>
    request<{ session: SessionDetail }>(sessionUrl(workspace, id)).then((r) => r.session),

  create: (workspace: string, title?: string) =>
    request<{ session: SessionSummary }>(workspaceApi(workspace, "/sessions"), {
      method: "POST",
      body: JSON.stringify({ title }),
    }).then((r) => r.session),

  /**
   * Archive the session: it leaves the sidebar and moves to Settings →
   * Archived sessions. Reversible; `remove` deletes it for good instead.
   */
  archive: (workspace: string, id: string) =>
    request<void>(`${sessionUrl(workspace, id)}/archive`, { method: "POST" }),

  /** Put an archived session back in the sidebar. */
  unarchive: (workspace: string, id: string) =>
    request<void>(`${sessionUrl(workspace, id)}/archive`, { method: "DELETE" }),

  /** Pin the session above the sidebar's Recent group. `unpin` reverses it. */
  pin: (workspace: string, id: string) =>
    request<void>(`${sessionUrl(workspace, id)}/pin`, { method: "POST" }),

  /** Return a pinned session to its place in the sidebar's Recent group. */
  unpin: (workspace: string, id: string) =>
    request<void>(`${sessionUrl(workspace, id)}/pin`, { method: "DELETE" }),

  /** Permanently delete the session. `archive` is the reversible option. */
  remove: (workspace: string, id: string) =>
    request<void>(sessionUrl(workspace, id), { method: "DELETE" }),

  /**
   * Archive many sessions at once, for the all-sessions screen's selection.
   * Resolves with how many were archived; `removeMany` deletes for good.
   */
  archiveMany: (workspace: string, ids: string[]) =>
    bulkSessions(workspace, "archive", ids),

  /** Permanently delete many sessions at once; `archiveMany` is reversible. */
  removeMany: (workspace: string, ids: string[]) =>
    bulkSessions(workspace, "delete", ids),

  options: (workspace: string) =>
    request<ChatOptions>(workspaceApi(workspace, "/chat/options")),

  /**
   * Send a message or regenerate. Returns as soon as the run is queued (or,
   * when another run is working, as soon as the message is queued behind it);
   * the reply arrives on the session's event stream (see `subscribe`).
   */
  startRun: (workspace: string, id: string, body: ChatRequest) =>
    request<StartRunResponse>(`${sessionUrl(workspace, id)}/runs`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /**
   * Take a message back out of the session's queue before its turn starts
   * (docs/queued-messages.md).
   */
  withdrawQueued: (workspace: string, id: string, messageId: string) =>
    request<void>(
      `${sessionUrl(workspace, id)}/queue/${encodeURIComponent(messageId)}`,
      { method: "DELETE" }
    ),

  cancelRun: (workspace: string, runId: string) =>
    request<{ run: RunInfo }>(
      workspaceApi(workspace, `/runs/${encodeURIComponent(runId)}/cancel`),
      { method: "POST" }
    ).then((r) => r.run),

  /** "Stop all": the active manager run and every active subagent. */
  stop: (workspace: string, id: string) =>
    request<void>(`${sessionUrl(workspace, id)}/stop`, { method: "POST" }),

  /** Ask one subagent of a session to stop. */
  cancelSubagent: (workspace: string, id: string, subagentId: string) =>
    request<{ title: string }>(
      `${sessionUrl(workspace, id)}/subagents/${encodeURIComponent(subagentId)}/cancel`,
      { method: "POST" }
    ),

  /**
   * Upload one file to the session; the returned metadata goes on the message.
   * `name` is the file's name (the server sanitizes it). 413: larger than
   * `ChatOptions.files.maxBytes`. The body is the raw file, so this can't use
   * `request` (which sends JSON).
   */
  uploadFile: async (
    workspace: string,
    sessionId: string,
    file: Blob,
    name: string,
    signal?: AbortSignal
  ) => {
    const res = await fetch(
      `${sessionUrl(workspace, sessionId)}/files?name=${encodeURIComponent(name)}`,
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
  createPullRequest: (workspace: string, id: string, repositoryId?: string) =>
    request<CreatePullRequestResponse>(`${sessionUrl(workspace, id)}/pull-requests`, {
      method: "POST",
      body: JSON.stringify({ repositoryId }),
    }).then((r) => r.repository),

  /**
   * Merge the session's pull request. `conflict: true` means GitHub refused for
   * conflicts: a subagent of the session now resolves them, and merging again
   * when it finishes completes the merge.
   */
  mergePullRequest: (workspace: string, id: string, repositoryId?: string) =>
    request<MergePullRequestResponse>(
      `${sessionUrl(workspace, id)}/pull-requests/merge`,
      { method: "POST", body: JSON.stringify({ repositoryId }) }
    ),

  /**
   * Follow a session's events starting after `cursor` (from `get`). The
   * browser reconnects on its own after network drops and resumes from the
   * last event it received. Returns a function that closes the stream.
   */
  subscribe(
    workspace: string,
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
    const source = new EventSource(
      `${sessionUrl(workspace, id)}/events?after=${cursor}`
    );
    source.onopen = () => handlers.onConnectionChange?.(true);
    source.onmessage = (message) => {
      let event: SessionEventEnvelope;
      try {
        event = JSON.parse(message.data);
      } catch {
        return; // Skip a malformed event rather than dropping the stream.
      }
      handlers.onEvent(event);
    };
    source.addEventListener("reset", () => {
      source.close();
      handlers.onReset();
    });
    source.addEventListener("gone", () => {
      source.close();
      handlers.onGone();
    });
    source.onerror = () => {
      // CONNECTING: the browser is retrying by itself. CLOSED: the server
      // refused the stream (non-200 response) and won't retry.
      handlers.onConnectionChange?.(false);
      if (source.readyState === EventSource.CLOSED) handlers.onFailed();
    };
    return () => source.close();
  },
};
