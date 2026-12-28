// HTTP client for the server's worker API. The worker only ever makes outbound
// requests, authenticated with the worker token. Every request says which
// protocol it speaks, and only an answer marked `X-Apex-Api: 1` is believed: a
// proxy's 404 or 403 must not stop a worker.
import { setTimeout as sleep } from "node:timers/promises";

import type {
  ClaimedRun,
  ClaimRequest,
  ClaimResponse,
  Heartbeat,
  HeartbeatResponse,
  ImageLogChunk,
  SandboxExit,
  SandboxIssueReport,
  WorkerIdentity,
} from "@apex/protocol/dispatch";
import type { GitAccessResponse } from "@apex/protocol/git";
import { PROTOCOL_HEADER, PROTOCOL_VERSION, isApexResponse } from "@apex/protocol/version";

/** Heartbeats have to fit inside the worker's 5 s interval. */
const HEARTBEAT_TIMEOUT_MS = 5_000;
/** Keep retrying an `exited` report for this long, then give up. */
const GIVE_UP_MS = 20_000;
/** How much of a body (a proxy's error page) goes into a log line. */
const DETAIL_MAX = 300;
/** Every request other than a heartbeat gets this long, per attempt. */
const REQUEST_TIMEOUT_MS = 15_000;
/** The first retry delay of a report, doubled after each failure. */
const RETRY_DELAY_MS = 250;

/** Network error, a page from something in front of the backend, 429 or 5xx: worth retrying. */
export class RetryableError extends Error {}

/** The worker token is wrong. */
export class WorkerAuthError extends Error {}

/** Another process with the same token took over. */
export class WorkerTakenOverError extends Error {}

/** The backend refuses this worker. */
export class WorkerForbiddenError extends Error {}

/**
 * The backend no longer serves this worker's `PROTOCOL_VERSION` (426): it is
 * too old, and no retry helps.
 */
export class WorkerProtocolError extends Error {}

export type WorkerBackend = {
  claim(request: ClaimRequest, signal: AbortSignal): Promise<ClaimedRun[]>;
  heartbeat(report: Heartbeat, signal?: AbortSignal): Promise<HeartbeatResponse>;
  sandboxExited(runId: string, exit: SandboxExit, signal?: AbortSignal): Promise<void>;
  /**
   * Report something about a sandbox that `exited` doesn't carry, kept as a
   * run issue. Optional so test doubles can leave it out.
   */
  sandboxIssue?(runId: string, report: SandboxIssueReport, signal?: AbortSignal): Promise<void>;
  /** Access to read a repository of `ClaimedRun.repositories`, for the worker's copy of it. Not retried either. */
  repositoryGit(runId: string, repositoryId: string, identity: WorkerIdentity, signal: AbortSignal): Promise<GitAccessResponse>;
  /** Access to read the repository an image is built from. Not retried: the caller has pauses of its own. */
  imageGit(id: string, identity: WorkerIdentity, signal: AbortSignal): Promise<GitAccessResponse>;
  imageLog(id: string, chunk: ImageLogChunk, signal: AbortSignal): Promise<void>;
};

export type BackendOptions = {
  /** The first retry delay of a report, in ms. Default 250; tests shorten it. */
  retryDelayMs?: number;
  log?(...args: unknown[]): void;
};

export class Backend implements WorkerBackend {
  readonly #base: string;
  readonly #token: string;
  readonly #retryDelayMs: number;
  readonly #log: (...args: unknown[]) => void;

  constructor(baseUrl: string, token: string, options: BackendOptions = {}) {
    this.#base = `${baseUrl.replace(/\/+$/, "")}/api/worker`;
    this.#token = token;
    this.#retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
    this.#log = options.log ?? (() => {});
  }

  /** Long-poll for queued runs. The request is aborted on shutdown. */
  async claim(request: ClaimRequest, signal: AbortSignal): Promise<ClaimedRun[]> {
    const res = await this.#request("claim", request, { signal });
    return ((await res.json()) as ClaimResponse).runs;
  }

  /** One heartbeat. No retries: the next one is 5 s away. */
  async heartbeat(report: Heartbeat, signal?: AbortSignal): Promise<HeartbeatResponse> {
    const res = await this.#request("heartbeat", report, {
      signal: withTimeout(signal, HEARTBEAT_TIMEOUT_MS),
    });
    return (await res.json()) as HeartbeatResponse;
  }

  /** Report a sandbox that couldn't start or has stopped. Retried like runner requests. */
  async sandboxExited(runId: string, exit: SandboxExit, signal?: AbortSignal): Promise<void> {
    await this.#report(`sandboxes/${encodeURIComponent(runId)}/exited`, exit, signal);
  }

  /** Report a run issue about a sandbox. Retried like `sandboxExited`. */
  async sandboxIssue(
    runId: string,
    report: SandboxIssueReport,
    signal?: AbortSignal
  ): Promise<void> {
    await this.#report(`sandboxes/${encodeURIComponent(runId)}/issues`, report, signal);
  }

  async repositoryGit(runId: string, repositoryId: string, identity: WorkerIdentity, signal: AbortSignal): Promise<GitAccessResponse> {
    const res = await this.#request(`sandboxes/${encodeURIComponent(runId)}/repositories/${encodeURIComponent(repositoryId)}/git`, identity, {
      signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
    });
    return (await res.json()) as GitAccessResponse;
  }

  async imageGit(id: string, identity: WorkerIdentity, signal: AbortSignal): Promise<GitAccessResponse> {
    const res = await this.#request(`images/${encodeURIComponent(id)}/git`, identity, {
      signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
    });
    return (await res.json()) as GitAccessResponse;
  }

  async imageLog(id: string, chunk: ImageLogChunk, signal: AbortSignal): Promise<void> {
    await this.#report(`images/${encodeURIComponent(id)}/log`, chunk, signal);
  }

  /** One request, retried with backoff while it is worth it, up to `GIVE_UP_MS`. */
  async #report(path: string, body: unknown, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + GIVE_UP_MS;
    let delay = this.#retryDelayMs;
    for (;;) {
      try {
        await this.#request(path, body, { signal: withTimeout(signal, REQUEST_TIMEOUT_MS) });
        return;
      } catch (err) {
        if (!(err instanceof RetryableError) || signal?.aborted || Date.now() + delay > deadline) throw err;
        this.#log(`Request failed (${err.message}); retrying in ${delay} ms`);
        // An abort ends the wait; the next attempt then fails at once.
        await sleep(delay, undefined, { signal }).catch(() => {});
        delay = Math.min(delay * 2, 4_000);
      }
    }
  }

  async #request(path: string, body: unknown, opts: { signal: AbortSignal }): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.#base}/${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#token}`,
          "Content-Type": "application/json",
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        },
        body: JSON.stringify(body),
        // A redirect would turn the POST into a GET without the token.
        redirect: "manual",
        signal: opts.signal,
      });
    } catch (err) {
      throw new RetryableError(errorMessage(err));
    }
    if (res.ok) return res;

    const moved = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (moved) throw new RetryableError(`The server's address redirects to ${moved}: use that one`);
    const text = await res.text().catch(() => "");
    // Only an answer marked `X-Apex-Api: 1` is the backend's own. A 401, 403
    // or 409 without it came from a proxy, a CDN or a crash page, so this
    // worker's runs are still fine: retry instead of believing it.
    if (!isApexResponse(res.headers)) {
      const reason = reasonOf(text);
      throw new RetryableError(
        `HTTP ${res.status} from something that isn't Apex${reason ? `: ${reason}` : ""}`
      );
    }
    const detail = reasonOf(text);
    if (res.status === 401) {
      throw new WorkerAuthError(detail || "The worker token was rejected.");
    }
    if (res.status === 409) {
      throw new WorkerTakenOverError(detail || "Another process with the same worker token took over.");
    }
    if (res.status === 403) {
      throw new WorkerForbiddenError(
        detail || "The backend doesn't accept this worker."
      );
    }
    if (res.status === 426) {
      throw new WorkerProtocolError(
        `This worker is too old for the backend.${detail ? ` ${detail}` : ""}`
      );
    }
    if (res.status === 429 || res.status >= 500) {
      throw new RetryableError(`HTTP ${res.status} ${detail}`.trim());
    }
    throw new Error(`HTTP ${res.status} ${detail}`.trim());
  }
}

/**
 * The backend's reason for a failed request: the `error` field of its JSON
 * body, or at most `DETAIL_MAX` characters of whatever answered instead.
 */
function reasonOf(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      const reason = (parsed as { error?: unknown }).error;
      if (typeof reason === "string") return reason.trim();
    }
  } catch {
    // Not JSON: a proxy's HTML page. Keep a short piece of it.
  }
  return trimmed.length > DETAIL_MAX ? `${trimmed.slice(0, DETAIL_MAX)}…` : trimmed;
}

/** The request's own timeout, combined with the caller's signal. */
function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  return AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(ms)]);
}

export function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
