// The run's transcript for Codex: its session rollout, the JSONL file Codex
// appends every turn item to under `$CODEX_HOME/sessions`. Codex resumes a
// thread by id, from that file, so the transcript keeps the file's path
// relative to CODEX_HOME beside its contents:
//
//   {"type":"apex-transcript","runtime":"codex-sdk",…,"threadId":…,"sessionFile":"sessions/…"}
//   …the rollout's lines…
//
// A resumed run writes the saved rollout back to the same path in its new
// CODEX_HOME, with the paths moved to the new working directory, and Codex
// continues the thread instead of starting over.
import { mkdir, open, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Usage } from "@openai/codex-sdk";

import { readJsonLines, rebasePaths } from "@apex/agent/transcript";
import type { ContextUse } from "@apex/protocol/sessions";

export const TRANSCRIPT_TYPE = "apex-transcript";

export type TranscriptHeader = {
  type: typeof TRANSCRIPT_TYPE;
  runtime: "codex-sdk";
  version: 1;
  /** Codex's thread id, to `resumeThread`. */
  threadId: string;
  /** The rollout's path under CODEX_HOME, with forward slashes. */
  sessionFile: string;
  /** The working directory the rollout's paths name. */
  cwd: string;
};

/** A rollout path this runtime wrote and may write back: under `sessions/`. */
function safeSessionFile(value: unknown): string {
  if (typeof value !== "string") throw new Error("it has no session file");
  const file = value.replaceAll("\\", "/");
  const parts = file.split("/");
  if (parts[0] !== "sessions" || parts.length < 2 || parts.includes("..") || !file.endsWith(".jsonl")) {
    throw new Error("its session file isn't under sessions/");
  }
  return parts.join("/");
}

/** The JSON objects of a text of JSON lines, dropping a torn last line. */
function jsonLines(text: string): string[] {
  return text.split("\n").filter((line) => {
    if (!line.trim()) return false;
    try {
      const value: unknown = JSON.parse(line);
      return typeof value === "object" && value !== null && !Array.isArray(value);
    } catch {
      return false;
    }
  });
}

export type SavedSession = { threadId: string; sessionFile: string; lines: string[] };

/**
 * The saved session in `file`, with its paths moved to `cwd`. Throws when the
 * file isn't a Codex transcript this runtime can continue.
 */
export async function readTranscript(file: string, cwd: string): Promise<SavedSession> {
  const lines = await readJsonLines(file);
  const header =
    lines.length > 0
      ? (JSON.parse(lines[0]) as Partial<TranscriptHeader>)
      : ({} as Partial<TranscriptHeader>);
  if (
    header.type !== TRANSCRIPT_TYPE ||
    header.runtime !== "codex-sdk" ||
    typeof header.threadId !== "string" ||
    !header.threadId ||
    typeof header.cwd !== "string"
  ) {
    throw new Error("it isn't a Codex transcript");
  }
  const sessionFile = safeSessionFile(header.sessionFile);
  const rollout: string[] = [];
  for (const line of lines.slice(1)) {
    try {
      const value: unknown = JSON.parse(line);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        rollout.push(rebasePaths(line, header.cwd, cwd));
      }
    } catch {
      // A torn line is dropped, as readJsonLines does.
    }
  }
  if (!rollout.length) throw new Error("it has no entries");
  return { threadId: header.threadId, sessionFile, lines: rollout };
}

export type RolloutUsage = {
  /** What the thread used since it began. */
  total?: Usage;
  context?: ContextUse;
  /** Times these lines say the conversation was summarized. */
  compactions: number;
};

/** What rollout lines say, the last word of each. */
export function rolloutUsage(lines: string[]): RolloutUsage {
  const found: RolloutUsage = { compactions: 0 };
  for (const line of lines) {
    // Most lines are messages, some of them long.
    if (!line.includes('"token_count"') && !line.includes('"compacted"')) continue;
    const { type, payload } = JSON.parse(line) as {
      type?: string;
      payload?: {
        type?: string;
        info?: {
          total_token_usage?: Usage;
          /** The last response's, or after a compaction an estimate of what is left. */
          last_token_usage?: { total_tokens?: number };
          model_context_window?: number | null;
        } | null;
      };
    };
    if (type === "compacted") found.compactions++;
    if (payload?.type !== "token_count" || !payload.info) continue;
    const { total_token_usage: total, last_token_usage: last, model_context_window: window } = payload.info;
    if (total) found.total = total;
    if (last?.total_tokens) found.context = { tokens: last.total_tokens, ...(window && { window }) };
  }
  return found;
}

/**
 * Reads what Codex adds to a thread's rollout while it works. Its events only
 * say what a turn used once it is over; the rollout says it after every response.
 */
export class RolloutReader {
  readonly #home: string;
  readonly #threadId: string;
  #file: string | undefined;
  #offset = 0;

  constructor(home: string, threadId: string) {
    this.#home = home;
    this.#threadId = threadId;
  }

  /** Leaves out what a restored rollout already has. */
  async skip(file: string): Promise<void> {
    this.#file = file;
    this.#offset = (await stat(file)).size;
  }

  /** The whole lines written since the last call. */
  async read(): Promise<string[]> {
    if (!this.#file) {
      const found = await findSessionFile(this.#home, this.#threadId);
      if (!found) return [];
      this.#file = path.join(this.#home, ...found.split("/"));
    }
    const file = await open(this.#file);
    try {
      const length = (await file.stat()).size - this.#offset;
      if (length <= 0) return [];
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, this.#offset);
      const end = buffer.subarray(0, bytesRead).lastIndexOf("\n") + 1;
      this.#offset += end;
      return jsonLines(buffer.toString("utf8", 0, end));
    } finally {
      await file.close();
    }
  }
}

/** Codex names the rollout after the thread id, in a date folder. */
async function findSessionFile(home: string, threadId: string): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = (await readdir(path.join(home, "sessions"), { recursive: true })) as string[];
  } catch {
    return undefined;
  }
  const matches = entries
    .map((entry) => entry.replaceAll("\\", "/"))
    .filter((entry) => entry.endsWith(".jsonl") && entry.includes(threadId))
    .sort();
  const found = matches.at(-1);
  return found ? `sessions/${found}` : undefined;
}

/** Write the saved rollout where Codex looks for it: CODEX_HOME/<sessionFile>. */
export async function restoreSession(
  saved: SavedSession,
  home: string
): Promise<string> {
  const file = path.join(home, ...saved.sessionFile.split("/"));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${saved.lines.join("\n")}\n`, "utf8");
  return file;
}

/**
 * Keeps `AgentContext.transcript` in step with the live rollout. Codex writes
 * the file itself; the writer rewrites the transcript from it every
 * `intervalMs` (the runner saves it every two minutes) and once when the run
 * is done. A rewrite is atomic, so a save never uploads half a file.
 */
export class TranscriptWriter {
  readonly #file: string | undefined;
  readonly #home: string;
  readonly #cwd: string;
  readonly #intervalMs: number;
  #threadId: string | undefined;
  #sessionFile: string | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #writing: Promise<void> = Promise.resolve();

  constructor(options: {
    file: string | undefined;
    home: string;
    cwd: string;
    intervalMs?: number;
  }) {
    this.#file = options.file;
    this.#home = options.home;
    this.#cwd = options.cwd;
    this.#intervalMs = options.intervalMs ?? 60_000;
  }

  /** The thread started: remember it and start checkpointing. */
  start(threadId: string, sessionFile?: string) {
    this.#threadId = threadId;
    this.#sessionFile = sessionFile;
    if (!this.#file || this.#timer) return;
    this.#timer = setInterval(() => void this.checkpoint(), this.#intervalMs);
    this.#timer.unref();
    void this.checkpoint();
  }

  /** Write the transcript now, if there is one and it changed. Never throws. */
  checkpoint(): Promise<void> {
    this.#writing = this.#writing.then(() => this.#write()).catch(() => {});
    return this.#writing;
  }

  /** Stop checkpointing and write what is there. */
  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.checkpoint();
  }

  async #write(): Promise<void> {
    if (!this.#file || !this.#threadId) return;
    const sessionFile = this.#sessionFile ?? (await findSessionFile(this.#home, this.#threadId));
    if (!sessionFile) return;
    let rollout: string;
    try {
      rollout = await readFile(path.join(this.#home, ...sessionFile.split("/")), "utf8");
    } catch {
      return;
    }
    const lines = jsonLines(rollout);
    if (!lines.length) return;
    const header: TranscriptHeader = {
      type: TRANSCRIPT_TYPE,
      runtime: "codex-sdk",
      version: 1,
      threadId: this.#threadId,
      sessionFile,
      cwd: this.#cwd,
    };
    const text = `${JSON.stringify(header)}\n${lines.join("\n")}\n`;
    const temporary = `${this.#file}.tmp`;
    await writeFile(temporary, text, "utf8");
    await rename(temporary, this.#file);
    this.#sessionFile = sessionFile;
  }
}
