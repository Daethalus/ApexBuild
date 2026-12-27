// Browser-side client for the account's director: `/api/director`.
// The director is account-level, so no URL here names a workspace; every
// route resolves the caller's director and sessions by owner.
import { request } from "@/lib/api-client";
import type {
  DirectorAgent,
  DirectorResponse,
  DirectorSessionSummary,
  DirectorSessionsResponse,
} from "@apex/protocol/director";
import {
  DEFAULT_SESSION_AUTONOMY,
  type ChatRequest,
  type RunInfo,
  type SessionAutonomy,
  type SessionDetail,
  type SessionEventEnvelope,
} from "@apex/protocol/sessions";

export { ApiError } from "@/lib/api-client";

const DIRECTOR = "/api/director";

const sessionUrl = (id: string) => `${DIRECTOR}/sessions/${encodeURIComponent(id)}`;

/** `POST /api/director/sessions` returns the new session's summary. */
export type CreateDirectorSessionResponse = { session: DirectorSessionSummary };

export const directorApi = {
  get: () => request<DirectorResponse>(DIRECTOR).then((r) => r.director),

  update: (body: Partial<Pick<DirectorAgent, "name" | "instructions" | "runtimes">>) =>
    request<DirectorResponse>(DIRECTOR, {
      method: "PATCH",
      body: JSON.stringify(body),
    }).then((r) => r.director),

  /** Sessions newest first, with the director and the open escalations count. */
  sessions: (includeArchived = false) => request<DirectorSessionsResponse>(`${DIRECTOR}/sessions${includeArchived ? "?includeArchived=true" : ""}`),

  /** `POST /api/director/sessions`: a new session with its autonomy level (default Ask first). */
  createSession: (autonomy: SessionAutonomy = DEFAULT_SESSION_AUTONOMY) =>
    request<CreateDirectorSessionResponse>(`${DIRECTOR}/sessions`, {
      method: "POST",
      body: JSON.stringify({ autonomy }),
    }).then((r) => r.session),

  getSession: (id: string) =>
    request<{ session: SessionDetail }>(sessionUrl(id)).then((r) => r.session),

  removeSession: (id: string) => request<void>(sessionUrl(id), { method: "DELETE" }),
  archiveSession: (id: string, archived: boolean) =>
    request<void>(sessionUrl(id), { method: "PATCH", body: JSON.stringify({ archived }) }),

  pinSession: (id: string, pinned: boolean) =>
    request<void>(sessionUrl(id), { method: "PATCH", body: JSON.stringify({ pinned }) }),

  /** Change how much this session may do without asking first. */
  setAutonomy: (id: string, autonomy: SessionAutonomy) =>
    request<void>(sessionUrl(id), { method: "PATCH", body: JSON.stringify({ autonomy }) }),

  /** Send a message (or regenerate). Returns once the run is queued. Director sessions never queue messages. */
  startRun: (id: string, body: ChatRequest) =>
    request<{ run: RunInfo }>(`${sessionUrl(id)}/runs`, {
      method: "POST",
      body: JSON.stringify(body),
    }).then((r) => r.run),

  /** Stop the director session's active run. */
  stop: (id: string) => request<{ stopped: boolean }>(`${sessionUrl(id)}/stop`, { method: "POST" }),

  /**
   * Follow a session's events starting after `cursor`. The browser reconnects
   * by itself and resumes from the last event it received. Returns a function
   * that closes the stream.
   */
  subscribe(
    id: string,
    cursor: number,
    handlers: {
      onEvent: (event: SessionEventEnvelope) => void;
      /** The cursor is no longer available: reload the snapshot, then resubscribe. */
      onReset: () => void;
      /** The session no longer exists (or isn't the caller's). */
      onGone: () => void;
      /** The stream failed and the browser gave up retrying (e.g. HTTP 500). */
      onFailed: () => void;
      /** `true` while connected, `false` while the browser is reconnecting. */
      onConnectionChange?: (connected: boolean) => void;
    }
  ) {
    const source = new EventSource(`${sessionUrl(id)}/events?after=${cursor}`);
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
