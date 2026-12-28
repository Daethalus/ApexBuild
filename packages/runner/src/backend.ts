// HTTP client for the backend's runner API. The runner only ever makes
// outbound requests, authenticated with its run token.
import { createReadStream, createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";

import type { FileAttachment, UploadFileResponse } from "@apex/protocol/files";
import type { GitAccessRequest, GitAccessResponse, GitStateReport } from "@apex/protocol/git";
import {
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  isApexResponse,
} from "@apex/protocol/version";
import {
  MAX_EVENTS_PER_BATCH,
  type PlatformToolCall,
  type PlatformToolResult,
  type RunnerJob,
  type RuntimeModelsReport,
  type RunnerCommand,
  type RunnerEvent,
  type RunnerEventBody,
  type RunnerEventsResponse,
} from "@apex/protocol/runner";

import type { RunIssueReport, RunnerHealth } from "@apex/protocol/run-issues";
import { RUNNER_HEALTH_INTERVAL_MS } from "@apex/protocol/run-issues";

import { log } from "./log.ts";
import { redactDeep } from "./redact.ts";

/** How long deltas are held to be sent together. */
const LINGER_MS = 40;
/** A heartbeat goes out after this long without any request. The backend's lease is 60 s. */
const HEARTBEAT_MS = 5_000;

/**
 * How long every retried runner call keeps trying while the backend is away: 5 min, overridable with
 * `APEX_RUNNER_OUTAGE_MS`. A restart and a crash of the server look the
 * same from here, so the agent keeps working and the events
 * queue in memory until the backend is back.
 */
const RUNNER_OUTAGE_MS = 5 * 60_000;

/**
 * The configured retry window. Read per call, not once at startup, so a test
 * can choose a window just for the call it is making.
 */
function outageWindowMs(): number {
  return positiveOr(Number(process.env.APEX_RUNNER_OUTAGE_MS), RUNNER_OUTAGE_MS);
}

/**
 * `getJob` has a shorter deadline: a runner that can't fetch its job hasn't
 * started anything worth saving. It stays inside the backend's provisioning
 * lease (`PROVISION_LEASE_MS`, 120 s), which requeues the run afterwards. It
 * was 20 s, barely more than one attempt's timeout, so a single stalled
 * request at startup ended the run.
 */
const GET_JOB_GIVE_UP_MS = 90_000;

/** One file download or upload attempt. */
const FILE_TRANSFER_TIMEOUT_MS = 5 * 60_000;

/** One attempt's timeout. Every retried call gets its own. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The longest a tool spec may ask one attempt to wait (`timeoutMs`). A
 * Cloudflare proxy in front of ApexBuild gives up on a request after 100 s,
 * so waiting longer would only turn its 524 into a retry.
 */
export const MAX_TOOL_WAIT_MS = 98_000;

/** One tool attempt's wait: the spec's `timeoutMs` within [15 s, 98 s], else 15 s. */
export function toolWaitMs(timeoutMs: number | undefined): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) return REQUEST_TIMEOUT_MS;
  return Math.round(Math.min(Math.max(timeoutMs, REQUEST_TIMEOUT_MS), MAX_TOOL_WAIT_MS));
}

/** How long an issue report keeps trying: it must not hold up a stopping runner. */
const ISSUE_REPORT_WINDOW_MS = 10_000;

/** A backend outage, as the runner saw it, reported once it is over. */
export type BackendOutage = { startedAt: Date; seconds: number; lastError: string };

let outageListener: ((outage: BackendOutage) => void) | undefined;

/**
 * Called once each time the backend answers again after being unreachable,
 * with how long and the last error, so the runner can report it. One listener; a new one replaces the old.
 */
export function onBackendOutageEnded(listener: ((outage: BackendOutage) => void) | undefined) {
  outageListener = listener;
}

/** The outage in progress, if the backend is unreachable right now. */
export function currentOutage(): BackendOutage | undefined {
  if (unreachableSince === undefined) return undefined;
  return {
    startedAt: new Date(unreachableSince),
    seconds: Math.round((Date.now() - unreachableSince) / 1000),
    lastError: lastOutageError ?? "",
  };
}

/** Network error, a proxy's answer, 429 or 5xx: worth retrying. */
class RetryableError extends Error {}

/** The backend refuses this runner's protocol version; retrying can't help. */
export class ProtocolTooOldError extends Error {}

/** `fallback` unless `value` is a positive finite number. */
function positiveOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export class Backend {
  readonly #base: string;
  readonly #token: string;

  constructor(baseUrl: string, runId: string, token: string) {
    this.#base = `${baseUrl.replace(/\/+$/, "")}/api/runner/runs/${encodeURIComponent(runId)}`;
    this.#token = token;
  }

  /**
   * The job: a run's assignment, or a model check's. `null` if it is gone
   * (cancelled, timed out, unknown).
   */
  async getJob(): Promise<RunnerJob | null> {
    return withRetries(
      () => this.#requestJson<RunnerJob>("GET", ""),
      undefined,
      GET_JOB_GIVE_UP_MS
    );
  }

  /** `null` means the backend refused the request; the run is over for us. */
  async postEvents(
    events: RunnerEvent[],
    health?: RunnerHealth
  ): Promise<RunnerEventsResponse | null> {
    return this.#requestJson<RunnerEventsResponse>("POST", "/events", {
      events,
      ...(health && { health }),
    });
  }

  /**
   * Report an issue the backend can't see. Accepted
   * after the run has closed too. Best effort: retried for `windowMs`, then
   * dropped with a log line; never throws, so a report can't fail a run.
   */
  async reportIssue(report: RunIssueReport, windowMs = ISSUE_REPORT_WINDOW_MS): Promise<boolean> {
    try {
      const res = await withRetries(
        // Errors and command lines, straight from the agent's processes.
        () => this.#request("POST", "/issues", redactDeep(report)),
        undefined,
        windowMs,
        { quiet: true }
      );
      return res !== null;
    } catch (err) {
      log(`Couldn't report the ${report.kind} issue:`, errorMessage(err));
      return false;
    }
  }

  /**
   * Report the models this runner offers. `false` when the backend no longer
   * accepts reports for the run (unknown token or the run ended). With
   * `retry`, network errors, 429 and 5xx are retried (a model check reports
   * once); otherwise they throw and the next minute's report tries again.
   */
  async reportRuntimeModels(report: RuntimeModelsReport, retry = false): Promise<boolean> {
    const send = () => this.#request("POST", "/runtimes", report);
    return (await (retry ? withRetries(send) : send())) !== null;
  }

  /**
   * Replace a model secret the runtime refreshed (Codex's ChatGPT sign-in
   * rotates auth.json's tokens). `id` is the secret's, when the backend gave
   * it. `false` when the backend refused it: the run ended, or the user no
   * longer has that secret.
   */
  async saveModelSecret(name: string, value: string, id?: string): Promise<boolean> {
    const res = await this.#request("POST", `/model-secrets/${encodeURIComponent(name)}`, { value, ...(id && { id }) });
    return res !== null;
  }

  /**
   * Call one platform tool. Network errors, 429 and 5xx are retried with the
   * same `callId`, so the backend can return the stored result of a call it
   * already executed. Tool-level problems come back as `isError`.
   *
   * `timeoutMs` is the tool spec's own wait for one attempt (a tool that
   * calls another server for longer than 15 s). It is sent
   * as `waitMs`, so the backend knows how long it may take.
   */
  async callTool(
    name: string,
    call: PlatformToolCall,
    signal: AbortSignal,
    timeoutMs?: number
  ): Promise<PlatformToolResult> {
    const path = `/tools/${encodeURIComponent(name)}`;
    const waitMs = toolWaitMs(timeoutMs);
    const body = JSON.stringify(waitMs === REQUEST_TIMEOUT_MS ? call : { ...call, waitMs });
    try {
      return await withRetries(async () => {
        const timeout = AbortSignal.timeout(waitMs);
        let res: Response;
        try {
          res = await fetch(`${this.#base}${path}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.#token}`,
              "Content-Type": "application/json",
              [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            },
            body,
            signal: AbortSignal.any([signal, timeout]),
          });
        } catch (err) {
          throw new RetryableError(errorMessage(err));
        }
        const apex = isApexResponse(res.headers);
        // A result that was cut off is not an empty result: ask again, and the
        // backend answers with the stored one.
        const text = res.ok ? await bodyOf(res) : await res.text().catch(() => "");
        if (res.ok) {
          try {
            return JSON.parse(text) as PlatformToolResult;
          } catch {
            return { content: text, isError: false };
          }
        }
        if (res.status === 429 || res.status >= 500) {
          throw new RetryableError(`HTTP ${res.status} ${text}`.trim());
        }
        if (res.status === 426 && apex) throw tooOldError(text);
        // The run is over: retrying cannot help, and the runner is stopping.
        // A 404/410 without the marker came from a proxy during a restart.
        if (res.status === 404 || res.status === 410) {
          if (apex) return { content: "The run has ended.", isError: true };
          throw new RetryableError(`HTTP ${res.status} from something that isn't Apex`);
        }
        if (!apex) throw new RetryableError(`HTTP ${res.status} ${text}`.trim());
        return {
          content: text || `The tool call failed with HTTP ${res.status}.`,
          isError: true,
        };
      }, () => signal.aborted);
    } catch (err) {
      return { content: `The tool call failed: ${errorMessage(err)}`, isError: true };
    }
  }

  /**
   * The URL and a token for one network git operation. Returns `ok: false`
   * when the run has ended (the caller is stopping anyway).
   */
  async gitAccess(request: GitAccessRequest, signal?: AbortSignal): Promise<GitAccessResponse> {
    try {
      const res = await withRetries(
        () => this.#requestJson<GitAccessResponse>("POST", "/git/access", request),
        () => signal?.aborted ?? false
      );
      return res ?? { ok: false, error: "The run has ended." };
    } catch (err) {
      return { ok: false, error: `Couldn't reach ApexBuild: ${errorMessage(err)}` };
    }
  }

  /** Report the session's repositories and branches. False when the run has ended. */
  async reportGitState(report: GitStateReport): Promise<boolean> {
    try {
      return (await withRetries(() => this.#request("POST", "/git/state", report))) !== null;
    } catch (err) {
      log("Reporting git state failed:", errorMessage(err));
      return false;
    }
  }

  /**
   * Download one of the run's files to `destination`. The backend streams it
   * or redirects to a presigned URL, which is fetched without the run token.
   * Network errors, 429 and 5xx are retried. Throws when it can't be had.
   */
  async downloadFile(fileId: string, destination: string, signal: AbortSignal): Promise<number> {
    return this.#download(`/files/${encodeURIComponent(fileId)}`, destination, signal);
  }

  /**
   * Download the transcript the assignment's `resume` continues, as stored
   * (gzip), to `destination`. Like `downloadFile`.
   */
  async downloadTranscript(destination: string, signal: AbortSignal): Promise<number> {
    return this.#download("/transcript", destination, signal);
  }

  /**
   * Save the run's transcript (gzip, `size` bytes at `file`), replacing what
   * it saved before. Network errors, 429 and 5xx are retried. `ok: false`
   * says why it wasn't saved (run ended, too large).
   */
  async uploadTranscript(
    file: { path: string; size: number; runtime: string; secretId?: string },
    signal: AbortSignal
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const query = new URLSearchParams({ runtime: file.runtime, ...(file.secretId && { secret: file.secretId }) });
    try {
      return await withRetries(async () => {
        let res: Response;
        try {
          res = await fetch(`${this.#base}/transcript?${query}`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${this.#token}`,
              "Content-Type": "application/gzip",
              "Content-Length": String(file.size),
            },
            body: Readable.toWeb(createReadStream(file.path)) as ReadableStream<Uint8Array>,
            duplex: "half",
            signal: AbortSignal.any([signal, AbortSignal.timeout(FILE_TRANSFER_TIMEOUT_MS)]),
          } as RequestInit);
        } catch (err) {
          throw new RetryableError(errorMessage(err));
        }
        const text = await res.text().catch(() => "");
        if (res.ok) return { ok: true as const };
        if (res.status === 429 || res.status >= 500) throw new RetryableError(`HTTP ${res.status} ${text}`.trim());
        if (res.status === 404 || res.status === 410) return { ok: false as const, error: "The run has ended." };
        return { ok: false as const, error: `HTTP ${res.status} ${text}`.trim() };
      }, () => signal.aborted);
    } catch (err) {
      return { ok: false, error: `Couldn't reach ApexBuild: ${errorMessage(err)}` };
    }
  }

  /** `GET ${path}` to `destination`, following a redirect to a presigned URL. */
  async #download(path: string, destination: string, signal: AbortSignal): Promise<number> {
    return withRetries(async () => {
      let res: Response;
      try {
        res = await fetch(`${this.#base}${path}`, {
          headers: {
            Authorization: `Bearer ${this.#token}`,
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          },
          redirect: "manual",
          signal: AbortSignal.any([signal, AbortSignal.timeout(FILE_TRANSFER_TIMEOUT_MS)]),
        });
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
          await res.body?.cancel();
          res = await fetch(new URL(location, res.url || this.#base), {
            headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
            signal: AbortSignal.any([signal, AbortSignal.timeout(FILE_TRANSFER_TIMEOUT_MS)]),
          });
        }
      } catch (err) {
        throw new RetryableError(errorMessage(err));
      }
      if (!res.ok || !res.body) {
        const detail = await res.text().catch(() => "");
        const error = `HTTP ${res.status} ${detail}`.trim();
        const apex = isApexResponse(res.headers);
        if (res.status === 429 || res.status >= 500) throw new RetryableError(error);
        if (res.status === 426 && apex) throw tooOldError(detail);
        if ((res.status === 404 || res.status === 410) && !apex) {
          throw new RetryableError(`HTTP ${res.status} from something that isn't Apex`);
        }
        if (!apex && res.status >= 400 && res.status < 500) throw new RetryableError(error);
        throw new Error(error);
      }
      let size = 0;
      try {
        await pipeline(
          Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>),
          new Transform({
            transform(chunk: Buffer, _encoding, done) {
              size += chunk.length;
              done(null, chunk);
            },
          }),
          createWriteStream(destination)
        );
      } catch (err) {
        if (signal.aborted) throw err;
        throw new RetryableError(errorMessage(err));
      }
      return size;
    }, () => signal.aborted);
  }

  /**
   * Upload a file the agent sends (`send_file`). Network errors, 429 and 5xx
   * are retried. `ok: false` carries the reason for the model (too large,
   * limit reached, run ended).
   */
  async uploadFile(
    file: { path: string; name: string; size: number; contentType: string },
    signal: AbortSignal
  ): Promise<{ ok: true; file: FileAttachment } | { ok: false; error: string }> {
    const result = await this.#upload(`/files?name=${encodeURIComponent(file.name)}`, file, signal);
    return result.ok ? { ok: true, file: (result.body as UploadFileResponse).file } : result;
  }

  /** POST a file's content as the raw body, with retries; the parsed JSON answer, or why not. */
  async #upload(
    pathAndQuery: string,
    file: { path: string; size: number; contentType: string },
    signal: AbortSignal
  ): Promise<{ ok: true; body: unknown } | { ok: false; error: string }> {
    try {
      return await withRetries(async () => {
        let res: Response;
        try {
          res = await fetch(`${this.#base}${pathAndQuery}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.#token}`,
              "Content-Type": file.contentType,
              "Content-Length": String(file.size),
              [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            },
            body: Readable.toWeb(createReadStream(file.path)) as ReadableStream<Uint8Array>,
            duplex: "half",
            signal: AbortSignal.any([signal, AbortSignal.timeout(FILE_TRANSFER_TIMEOUT_MS)]),
          } as RequestInit);
        } catch (err) {
          throw new RetryableError(errorMessage(err));
        }
        const text = await res.text().catch(() => "");
        const apex = isApexResponse(res.headers);
        if (res.ok) return { ok: true as const, body: JSON.parse(text) as unknown };
        if (res.status === 429 || res.status >= 500) {
          throw new RetryableError(`HTTP ${res.status} ${text}`.trim());
        }
        if (res.status === 426 && apex) throw tooOldError(text);
        if (res.status === 404 || res.status === 410) {
          if (apex) return { ok: false as const, error: "The run has ended." };
          throw new RetryableError(`HTTP ${res.status} from something that isn't Apex`);
        }
        if (!apex) throw new RetryableError(`HTTP ${res.status} ${text}`.trim());
        let error = text;
        try {
          error = (JSON.parse(text) as { error?: string }).error ?? text;
        } catch {
          // Not JSON: keep the text.
        }
        return { ok: false as const, error: error || `HTTP ${res.status}` };
      }, () => signal.aborted);
    } catch (err) {
      return { ok: false, error: `Couldn't reach ApexBuild: ${errorMessage(err)}` };
    }
  }

  /**
   * Follow the command stream until `signal` aborts or the run ends,
   * reconnecting after drops.
   */
  async listenForCommands(onCommand: (command: RunnerCommand) => void, signal: AbortSignal) {
    let delay = 500;
    while (!signal.aborted) {
      try {
        const res = await fetch(`${this.#base}/commands`, {
          headers: {
            Authorization: `Bearer ${this.#token}`,
            Accept: "text/event-stream",
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          },
          signal,
        });
        if (await streamIsOver(res)) return; // Run is over.
        if (!res.body) throw new RetryableError(`HTTP ${res.status} without a body`);
        delay = 500;
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of res.body) {
          buffer += decoder.decode(chunk, { stream: true });
          for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
            const data = buffer
              .slice(0, end)
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            buffer = buffer.slice(end + 2);
            if (!data) continue;
            try {
              onCommand(JSON.parse(data) as RunnerCommand);
            } catch {
              log("Ignoring malformed command:", data);
            }
          }
        }
        // The stream ended. Usually the run did too; reconnecting finds out.
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof ProtocolTooOldError) throw err;
        log("Command stream dropped:", errorMessage(err));
      }
      await sleep(delay, undefined, { signal }).catch(() => {});
      delay = Math.min(delay * 2, 5_000);
    }
  }

  /**
   * One request. Returns the response when OK, `null` on a marked 4xx (the
   * run is closed or this runner is not allowed to touch it), and throws
   * `RetryableError` when trying again may help. A 4xx without
   * `X-Apex-Api` came from a proxy during a restart, so it is retried rather
   * than believed. A marked 426 is
   * fatal: this runner is older than the backend and retrying can't help.
   *
   * Resolves with the whole body, read here so a connection that stalls or
   * drops after the headers is a `RetryableError` like any other outage.
   */
  async #request(method: "GET" | "POST", path: string, body?: unknown): Promise<string | null> {
    let res: Response;
    try {
      res = await fetch(`${this.#base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new RetryableError(errorMessage(err));
    }
    if (res.ok) return bodyOf(res);
    const detail = await res.text().catch(() => "");
    const apex = isApexResponse(res.headers);
    if (res.status === 429 || res.status >= 500) {
      throw new RetryableError(`HTTP ${res.status} ${detail}`.trim());
    }
    if (res.status === 426 && apex) throw tooOldError(detail);
    // 404/410 are the normal "run is over" answers, but only when Apex sent
    // them: a proxy's 404 or 410 during a restart must never end a run.
    if (res.status === 404 || res.status === 410) {
      if (apex) return null;
      throw new RetryableError(`HTTP ${res.status} from something that isn't Apex`);
    }
    if (!apex) throw new RetryableError(`HTTP ${res.status} ${detail}`.trim());
    // A marked 4xx that isn't 404/410 is a bug or a refusal; today's behaviour.
    log(`${method} ${path || "/"} rejected: HTTP ${res.status} ${detail}`);
    return null;
  }

  /** `#request`, with the body parsed. Anything but JSON is retried too. */
  async #requestJson<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T | null> {
    const text = await this.#request(method, path, body);
    if (text === null) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new RetryableError("The backend's answer wasn't JSON");
    }
  }
}

/**
 * A successful response's whole body. The request's timeout also covers the
 * body, and it surfaces here, not from `fetch`: headers can arrive and the
 * rest never follow. That is an outage, so it is retryable.
 */
async function bodyOf(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch (err) {
    throw new RetryableError(errorMessage(err));
  }
}

/**
 * Queues events, numbers them, and delivers them in order in small batches.
 * Also sends heartbeats while the agent is busy but quiet (long thinking,
 * slow tools) so the backend doesn't presume the runner dead.
 */
export class EventReporter {
  readonly #backend: Backend;
  readonly #onResponse: (res: RunnerEventsResponse) => void;
  readonly #onClosed: (why: { gaveUp?: string }) => void;
  #queue: RunnerEvent[] = [];
  #seq = 0;
  #closed = false;
  #posting: Promise<void> | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #lastRequestAt = Date.now();
  /** When the backend last accepted a batch: a run closed under us says how long ago. */
  #lastAcceptedAt: number | undefined;
  readonly #health: (() => Promise<RunnerHealth>) | undefined;
  #healthSentAt = 0;
  readonly #heartbeat: ReturnType<typeof setInterval>;

  constructor(
    backend: Backend,
    handlers: {
      /** Called with every response, e.g. to notice `cancelRequested`. */
      onResponse: (res: RunnerEventsResponse) => void;
      /**
       * The backend no longer accepts events for this run: it said `closed`,
       * or (`gaveUp`) it stayed unreachable for the whole outage window.
       */
      onClosed: (why: { gaveUp?: string }) => void;
      /** The runner's health, attached every `RUNNER_HEALTH_INTERVAL_MS`. */
      health?: () => Promise<RunnerHealth>;
    }
  ) {
    this.#backend = backend;
    this.#onResponse = handlers.onResponse;
    this.#onClosed = handlers.onClosed;
    this.#health = handlers.health;
    this.#heartbeat = setInterval(() => {
      const idle = !this.#queue.length && !this.#posting;
      if (idle && Date.now() - this.#lastRequestAt >= HEARTBEAT_MS) {
        this.send({ type: "heartbeat" });
      }
    }, 1_000);
  }

  get closed() {
    return this.#closed;
  }

  /** When the backend last accepted a batch, if it ever did. */
  get lastAcceptedAt(): Date | undefined {
    return this.#lastAcceptedAt === undefined ? undefined : new Date(this.#lastAcceptedAt);
  }

  /** Events waiting to be sent. */
  get queued() {
    return this.#queue.length;
  }

  send(event: RunnerEventBody) {
    if (this.#closed) return;
    this.#queue.push({ ...event, seq: ++this.#seq });
    if (!this.#posting && !this.#timer) {
      this.#timer = setTimeout(() => this.#flush(), LINGER_MS);
    }
  }

  /** Deliver everything queued. Resolves once sent, or once the run closed. */
  async drain() {
    while (!this.#closed && (this.#queue.length || this.#posting)) {
      if (!this.#posting) this.#flush();
      await this.#posting;
    }
  }

  stop() {
    clearInterval(this.#heartbeat);
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #flush() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#posting || this.#closed || !this.#queue.length) return;
    const batch = this.#queue.splice(0, MAX_EVENTS_PER_BATCH);
    this.#posting = this.#post(batch).finally(() => {
      this.#posting = null;
      if (this.#queue.length && !this.#closed) {
        this.#timer = setTimeout(() => this.#flush(), LINGER_MS);
      }
    });
  }

  async #post(batch: RunnerEvent[]) {
    const health = await this.#dueHealth();
    let gaveUp: string | undefined;
    const res = await withRetries(() => this.#backend.postEvents(batch, health)).catch((err) => {
      // A marked 426 ends the process (the run can't continue against a
      // backend that doesn't speak this runner's protocol); everything else
      // is a lost backend, and the run closes as it did before.
      if (err instanceof ProtocolTooOldError) throw err;
      gaveUp = errorMessage(err);
      log("Giving up on the backend:", gaveUp);
      return null;
    });
    this.#lastRequestAt = Date.now();
    if (!res) return this.#close({ gaveUp: gaveUp ?? "The backend refused the events." });
    if (res.status === "ok") this.#lastAcceptedAt = Date.now();
    this.#onResponse(res);
    if (res.status === "closed") this.#close({});
  }

  /** A health snapshot when one is due; never fails the post. */
  async #dueHealth(): Promise<RunnerHealth | undefined> {
    if (!this.#health || Date.now() - this.#healthSentAt < RUNNER_HEALTH_INTERVAL_MS) {
      return undefined;
    }
    this.#healthSentAt = Date.now();
    return this.#health().catch(() => undefined);
  }

  #close(why: { gaveUp?: string }) {
    if (this.#closed) return;
    this.#closed = true;
    this.#queue = [];
    this.stop();
    this.#onClosed(why);
  }
}

/**
 * A marked 426: this runner is older than the backend and the run can't go
 * on. The backend's detail is appended when it sent one.
 */
function tooOldError(detail: string): ProtocolTooOldError {
  let extra = detail.trim();
  try {
    extra = ((JSON.parse(detail) as { error?: string }).error ?? extra).trim();
  } catch {
    // Not JSON: the body is the detail.
  }
  return new ProtocolTooOldError(
    `This runner is too old for the backend.${extra ? ` ${extra}` : ""}`
  );
}

/**
 * What an SSE dial's answer means: `true` when the run is over (a
 * marked 404/410), throws for a marked 426, and throws `RetryableError` for
 * everything else so the caller reconnects with its backoff. A proxy's 404/410
 * during a restart must never end a run.
 */
async function streamIsOver(res: Response): Promise<boolean> {
  if (res.ok) {
    if (!res.body) throw new RetryableError(`HTTP ${res.status} without a body`);
    return false;
  }
  const detail = await res.text().catch(() => "");
  const apex = isApexResponse(res.headers);
  if (res.status === 426 && apex) throw tooOldError(detail);
  if (apex && (res.status === 404 || res.status === 410)) return true;
  if (res.status === 404 || res.status === 410) {
    throw new RetryableError(`HTTP ${res.status} from something that isn't Apex`);
  }
  throw new RetryableError(`HTTP ${res.status} ${detail}`.trim());
}

/** When the backend was first seen unreachable. */
let unreachableSince: number | undefined;

/** A human window for the outage log: minutes for real outages, seconds in tests. */
function windowLabel(ms: number): string {
  return ms >= 60_000
    ? `${Math.max(1, Math.round(ms / 60_000))} min`
    : `${Math.max(1, Math.round(ms / 1000))} s`;
}

/** The last error of the outage in progress. */
let lastOutageError: string | undefined;

/** Log once when a retry first finds the backend away, not on every attempt. */
function noteUnreachable(windowMs: number, err: unknown) {
  lastOutageError = errorMessage(err).slice(0, 300);
  if (unreachableSince !== undefined) return;
  unreachableSince = Date.now();
  log(`Backend unreachable (${lastOutageError}); retrying for up to ${windowLabel(windowMs)}`);
}

/** Log once when a retried call gets an answer again, and tell the listener. */
function noteReachable() {
  if (unreachableSince === undefined) return;
  const startedAt = new Date(unreachableSince);
  const seconds = Math.max(0, Math.round((Date.now() - unreachableSince) / 1000));
  const lastError = lastOutageError ?? "";
  unreachableSince = undefined;
  lastOutageError = undefined;
  log(`Backend reachable again after ${seconds} s`);
  outageListener?.({ startedAt, seconds, lastError });
}

/**
 * Retry `fn` with backoff while it throws `RetryableError`, up to `windowMs`
 * (the 5 min outage window by default; `getJob` uses its shorter one).
 * Attempts are silent: the outage is logged once when it starts and once when
 * it ends, so five minutes of retries don't fill the log.
 */
async function withRetries<T>(
  fn: () => Promise<T>,
  stop?: () => boolean,
  windowMs = outageWindowMs(),
  /** An issue report's retries don't start or end an outage of their own. */
  options: { quiet?: boolean } = {}
): Promise<T> {
  const deadline = Date.now() + windowMs;
  let delay = 250;
  for (;;) {
    try {
      const value = await fn();
      if (!options.quiet) noteReachable();
      return value;
    } catch (err) {
      if (!(err instanceof RetryableError) || stop?.() || Date.now() + delay > deadline) throw err;
      if (!options.quiet) noteUnreachable(windowMs, err);
      await sleep(delay);
      delay = Math.min(delay * 2, 4_000);
    }
  }
}

export function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
