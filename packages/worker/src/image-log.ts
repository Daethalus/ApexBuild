// Sends the log of pulling or building one image to the server while it grows.
// Secrets are masked in whole lines, so one can't slip through in two pieces.
import { redact } from "@apex/git";
import { MAX_IMAGE_LOG_CHARS } from "@apex/protocol/workspace-image";

const FLUSH_MS = 1_000;
const CHUNK_CHARS = 32 * 1024;
/** A line this long is sent in pieces, always keeping back more than a token's length. */
const LONG_LINE = 16 * 1024;
const KEEP_BACK = 4 * 1024;

export type ImageLogOptions = {
  /** Rejects when a piece didn't arrive; the log then goes on without it. */
  send(seq: number, text: string): Promise<void>;
  /** The first failure only. */
  onError(err: unknown): void;
  flushMs?: number;
};

export class ImageLog {
  readonly #options: ImageLogOptions;
  readonly #secrets: string[] = [];
  /** The unfinished last line, not masked yet. */
  #line = "";
  /** Masked and ready to be sent. */
  #ready = "";
  #seq = 0;
  #failed = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #sending: Promise<void> | null = null;

  constructor(options: ImageLogOptions) {
    this.#options = options;
  }

  /** Never let this value out. */
  mask(secret: string): void {
    this.#secrets.push(secret);
  }

  write(text: string): void {
    this.#line += text;
    // A progress bar rewrites its line with `\r` alone.
    const end = Math.max(this.#line.lastIndexOf("\n"), this.#line.lastIndexOf("\r")) + 1;
    if (end) this.#take(end);
    if (this.#line.length > LONG_LINE) {
      this.#line = redact(this.#line, this.#secrets);
      this.#take(Math.max(0, this.#line.length - KEEP_BACK));
    }
    if (this.#ready) this.#timer ??= setTimeout(() => this.#flush(), this.#options.flushMs ?? FLUSH_MS);
  }

  /** One line of the worker's own. */
  say(text: string): void {
    this.write(`${this.#line ? "\n" : ""}${text}\n`);
  }

  /** Send what is left. */
  async end(): Promise<void> {
    this.#take(this.#line.length);
    this.#flush();
    await this.#sending;
  }

  #take(length: number) {
    this.#ready += redact(this.#line.slice(0, length), this.#secrets);
    this.#line = this.#line.slice(length);
    // The server keeps the end of a log; there is no use in sending more.
    if (this.#ready.length > MAX_IMAGE_LOG_CHARS) {
      this.#ready = `[…]\n${this.#ready.slice(-MAX_IMAGE_LOG_CHARS / 2)}`;
    }
  }

  #flush() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#sending ??= this.#send().finally(() => {
      this.#sending = null;
    });
  }

  async #send() {
    while (this.#ready) {
      const text = this.#ready.slice(0, CHUNK_CHARS);
      this.#ready = this.#ready.slice(CHUNK_CHARS);
      try {
        await this.#options.send(++this.#seq, text);
      } catch (err) {
        if (!this.#failed) this.#options.onError(err);
        this.#failed = true;
      }
    }
  }
}
