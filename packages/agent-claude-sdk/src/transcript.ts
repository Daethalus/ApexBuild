// The run's transcript (`AgentContext.transcript`) for Claude Code: its
// session, kept through the SDK's `SessionStore` so the runtime never depends
// on where Claude Code keeps session files. Claude Code still writes its own
// copy (in a resumed run, to a temporary config folder the SDK removes); the
// store gets every entry right after, and appends it to the transcript file
// the worker saves. On resume, `load()` hands the saved entries back and the
// SDK rebuilds the session from them.
//
// The file: one header line (`TranscriptHeader`), then Claude Code's entries
// as it wrote them, one per line. Subagent transcripts (`key.subpath`) aren't
// kept: a resumed session doesn't need them.
import { randomUUID } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";

import type { ModelUsage, SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";

import { readJsonLines, rebasePaths } from "@apex/agent/transcript";
import { addTokens, NO_TOKENS, type TokenCounts } from "@apex/protocol/sessions";

export const TRANSCRIPT_TYPE = "apex-transcript";

export type TranscriptHeader = {
  type: typeof TRANSCRIPT_TYPE;
  runtime: "claude-agent-sdk";
  version: 1;
  /** Claude Code's session id, to `resume`. */
  sessionId: string;
  /** The working directory the entries' paths are relative to. */
  cwd: string;
};

/** What a session used since it began, in every run that continued it. */
export type SessionUsage = { tokens: TokenCounts; costUsd: number };

export function sessionUsage(modelUsage: Record<string, ModelUsage>, costUsd: number): SessionUsage {
  const tokens = Object.values(modelUsage).map((u) => ({
    input: u.inputTokens,
    cacheRead: u.cacheReadInputTokens,
    cacheWrite: u.cacheCreationInputTokens,
    output: u.outputTokens,
  }));
  return { tokens: tokens.reduce(addTokens, NO_TOKENS), costUsd };
}

/** The totals Claude Code saves in the transcript, and goes on from when it resumes the session. */
function savedUsage(entries: SessionStoreEntry[]): SessionUsage | undefined {
  const saved = entries.findLast((entry) => entry.type === "cost-state") as
    | { totalCostUSD?: unknown; modelUsage?: unknown }
    | undefined;
  if (typeof saved?.totalCostUSD !== "number" || !saved.modelUsage) return undefined;
  return sessionUsage(saved.modelUsage as Record<string, ModelUsage>, saved.totalCostUSD);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A saved transcript, ready to resume in `cwd`. Throws when it can't be read as one. */
export async function readTranscript(
  file: string,
  cwd: string
): Promise<{ sessionId: string; entries: SessionStoreEntry[] }> {
  const lines = await readJsonLines(file);
  const header = lines.length ? (JSON.parse(lines[0]) as Partial<TranscriptHeader>) : undefined;
  if (
    header?.type !== TRANSCRIPT_TYPE ||
    typeof header.sessionId !== "string" ||
    !UUID.test(header.sessionId) ||
    typeof header.cwd !== "string"
  ) {
    throw new Error("it isn't a Claude Code transcript");
  }
  const entries = lines
    .slice(1)
    .map((line) => JSON.parse(rebasePaths(line, header.cwd!, cwd)) as SessionStoreEntry)
    .filter((entry) => typeof entry.type === "string" && entry.type !== TRANSCRIPT_TYPE);
  if (!entries.length) throw new Error("it has no entries");
  return { sessionId: header.sessionId, entries };
}

/**
 * The session store of one attempt. Without a file (the worker saves
 * nothing) it only serves the resumed entries.
 */
export class TranscriptStore implements SessionStore {
  readonly sessionId: string;
  /** Whether the session continues a saved one (`resume`) rather than starting. */
  readonly resumed: boolean;
  /** What the resumed session had used before this run. */
  readonly before: SessionUsage | undefined;
  /** The session's latest totals, once this run saved any. */
  usage: SessionUsage | undefined;
  readonly #file: string | undefined;
  readonly #resumed: SessionStoreEntry[];
  readonly #seen = new Set<string>();
  #writing: Promise<void> = Promise.resolve();
  #error: unknown;

  private constructor(
    file: string | undefined,
    session: { sessionId: string; entries: SessionStoreEntry[] } | undefined
  ) {
    this.#file = file;
    this.sessionId = session?.sessionId ?? randomUUID();
    this.resumed = !!session;
    this.#resumed = session?.entries ?? [];
    this.before = savedUsage(this.#resumed);
    for (const entry of this.#resumed) if (entry.uuid) this.#seen.add(entry.uuid);
  }

  /**
   * Start the transcript file over: the header, then the resumed entries.
   * `session` absent: a new session.
   */
  static async open(
    file: string | undefined,
    cwd: string,
    session?: { sessionId: string; entries: SessionStoreEntry[] }
  ): Promise<TranscriptStore> {
    const store = new TranscriptStore(file, session);
    if (file) {
      const header: TranscriptHeader = {
        type: TRANSCRIPT_TYPE,
        runtime: "claude-agent-sdk",
        version: 1,
        sessionId: store.sessionId,
        cwd,
      };
      const lines = [header, ...store.#resumed].map((entry) => `${JSON.stringify(entry)}\n`);
      await writeFile(file, lines.join(""));
    }
    return store;
  }

  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    if (key.subpath || key.sessionId !== this.sessionId) return;
    this.usage = savedUsage(entries) ?? this.usage;
    if (!this.#file) return;
    // `uuid` is an idempotency key: a retried batch must not repeat entries.
    const fresh = entries.filter((entry) => !entry.uuid || !this.#seen.has(entry.uuid));
    if (!fresh.length) return;
    for (const entry of fresh) if (entry.uuid) this.#seen.add(entry.uuid);
    const text = fresh.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    const file = this.#file;
    // In call order: the file is append-only and its order is the session's.
    this.#writing = this.#writing.then(() =>
      appendFile(file, text).catch((err: unknown) => {
        this.#error ??= err;
      })
    );
    await this.#writing;
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    if (key.subpath || key.sessionId !== this.sessionId || !this.#resumed.length) return null;
    return this.#resumed;
  }

  /** Wait for the writes so far. Resolves with the first write error, if any. */
  async flush(): Promise<unknown> {
    await this.#writing;
    return this.#error;
  }

}
