// Runtime transcripts: the SDK session a run keeps,
// saved with the Apex session so the next run, or a retry of this one,
// continues it instead of starting over from the text history.
//
// Before the agent starts, the transcript the assignment's `resume` names is
// downloaded (`restoreTranscript`). While the run goes, the runtime keeps its
// own transcript in a file, and `TranscriptSync` saves it every few minutes
// when it changed, and once more when the run is done: a run that dies
// halfway (sandbox lost, backend gone) still leaves most of its work behind.
// The directory is the runner's, outside the agent's working directory.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

import { type ModelSecretChoice, providerOfSecret } from "@apex/protocol/model-secrets";
import type { AssignedResume } from "@apex/protocol/runner";
import { MAX_TRANSCRIPT_BYTES } from "@apex/protocol/runner";

import { type Backend, errorMessage } from "./backend.ts";

/** How often a changed transcript is saved while the run goes. */
export const CHECKPOINT_MS = 2 * 60_000;

/** What the transcript needs from the backend client (a stub in tests). */
export type TranscriptTransfer = Pick<Backend, "downloadTranscript" | "uploadTranscript">;

/** A private directory for the run's transcripts. */
export async function transcriptDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "apex-transcript-"));
}

/**
 * Download the transcript `resume` names into `dir`. Null when there is none
 * or it can't be had: the run then starts a new session, which is slower but
 * never wrong.
 */
export async function restoreTranscript(opts: {
  resume: AssignedResume | undefined;
  dir: string;
  backend: Pick<TranscriptTransfer, "downloadTranscript">;
  log: (...args: unknown[]) => void;
  signal: AbortSignal;
}): Promise<string | null> {
  if (!opts.resume) return null;
  const compressed = path.join(opts.dir, "resume.jsonl.gz");
  const file = path.join(opts.dir, "resume.jsonl");
  try {
    const size = await opts.backend.downloadTranscript(compressed, opts.signal);
    await pipeline(createReadStream(compressed), createGunzip(), createWriteStream(file));
    opts.log(
      `Continuing the ${opts.resume.runtime} session of run ${opts.resume.runId} (${size} bytes, ${opts.resume.covered} messages${opts.resume.retry ? ", retry" : ""}).`
    );
    return file;
  } catch (err) {
    opts.log(`Couldn't download the saved session; starting a new one: ${errorMessage(err)}`);
    await rm(file, { force: true }).catch(() => {});
    return null;
  } finally {
    await rm(compressed, { force: true }).catch(() => {});
  }
}

/** The providers whose transcripts are the account's: an endpoint may pass on to OpenAI. */
const BOUND_TO_SECRET = new Set(["openai", "openai-compatible"]);

/**
 * Whether an attempt with `secret` can continue `resume`. OpenAI's transcripts
 * hold reasoning only the account that wrote it can read, and every request
 * with another account's is refused.
 */
export const canContinueWith = (resume: AssignedResume, secret: ModelSecretChoice | undefined): boolean =>
  !secret || !BOUND_TO_SECRET.has(providerOfSecret(secret.name)) || resume.secretId === secret.id;

/** Redact each transcript line (JSONL) before it is compressed, keeping line boundaries. */
function redactingLines(redact: (text: string) => string): Transform {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  return new Transform({
    transform(chunk, _encoding, callback) {
      const text = rest + decoder.write(chunk as Buffer);
      const lines = text.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) this.push(`${redact(line)}\n`);
      callback();
    },
    flush(callback) {
      const tail = rest + decoder.end();
      if (tail) this.push(redact(tail));
      callback();
    },
  });
}

/**
 * Saves the run's transcript: `file`, written by the runtime of the current
 * attempt. Saves are one at a time; one that finds the file unchanged since
 * the last save sends nothing.
 */
export class TranscriptSync {
  readonly file: string;
  readonly #dir: string;
  readonly #backend: Pick<TranscriptTransfer, "uploadTranscript">;
  readonly #log: (...args: unknown[]) => void;
  readonly #redact: (text: string) => string;
  /**
   * Aborts saves under way when the backend closed the run. A cancel doesn't:
   * the last save after it is what a retry continues.
   */
  readonly #abort = new AbortController();
  /** Whether there is anything worth saving yet (the reply started). */
  readonly #worthSaving: () => boolean;
  #runtime: string | undefined;
  #secretId: string | undefined;
  /** The file as of the last save, to skip unchanged ones. */
  #saved: { size: number; mtimeMs: number } | undefined;
  #saving: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  constructor(opts: {
    dir: string;
    backend: Pick<TranscriptTransfer, "uploadTranscript">;
    log: (...args: unknown[]) => void;
    worthSaving: () => boolean;
    intervalMs?: number;
    /** Masks secret values before the file is compressed and uploaded. */
    redact?: (text: string) => string;
  }) {
    this.#dir = opts.dir;
    this.file = path.join(opts.dir, "transcript.jsonl");
    this.#backend = opts.backend;
    this.#log = opts.log;
    this.#redact = opts.redact ?? ((text) => text);
    this.#worthSaving = opts.worthSaving;
    this.#timer = setInterval(() => {
      if (!this.#saving) void this.save();
    }, opts.intervalMs ?? CHECKPOINT_MS);
    this.#timer.unref?.();
  }

  /**
   * A runtime attempt starts: its transcript replaces the last attempt's.
   * Resolves once the old file is gone, so the runtime starts a new one.
   */
  async begin(runtime: string, secretId?: string) {
    await this.#saving;
    this.#runtime = runtime;
    this.#secretId = secretId;
    this.#saved = undefined;
    await rm(this.file, { force: true });
  }

  /** Save the transcript now if it changed, after any save under way. Never throws. */
  save(): Promise<void> {
    const saving = (this.#saving ?? Promise.resolve()).then(() => this.#save()).catch(() => {});
    this.#saving = saving;
    void saving.then(() => {
      if (this.#saving === saving) this.#saving = undefined;
    });
    return saving;
  }

  /** Save one last time, then no more. */
  async finish(): Promise<void> {
    clearInterval(this.#timer);
    await this.save();
    this.#stopped = true;
  }

  /** No more saves; one under way is abandoned (the run is closed). */
  stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#abort.abort();
  }

  async #save() {
    if (this.#stopped || !this.#runtime || !this.#worthSaving()) return;
    const info = await stat(this.file).catch(() => null);
    if (!info?.size) return;
    if (this.#saved?.size === info.size && this.#saved.mtimeMs === info.mtimeMs) return;
    const compressed = path.join(this.#dir, "upload.jsonl.gz");
    try {
      // A snapshot: the runtime may append while it is compressed. Masks
      // the run's secret values line by line on the way in. A line cut off
      // at the end is dropped when the transcript is read back.
      await pipeline(
        createReadStream(this.file, { end: info.size - 1 }),
        redactingLines(this.#redact),
        createGzip(),
        createWriteStream(compressed)
      );
      const { size } = await stat(compressed);
      if (size > MAX_TRANSCRIPT_BYTES) {
        this.#log(`The transcript is too large to save (${size} bytes compressed).`);
        this.#saved = info;
        return;
      }
      const result = await this.#backend.uploadTranscript(
        { path: compressed, size, runtime: this.#runtime, ...(this.#secretId && { secretId: this.#secretId }) },
        this.#abort.signal
      );
      if (result.ok) this.#saved = info;
      else this.#log(`Saving the transcript failed: ${result.error}`);
    } catch (err) {
      this.#log(`Saving the transcript failed: ${errorMessage(err)}`);
    } finally {
      await rm(compressed, { force: true }).catch(() => {});
    }
  }
}
