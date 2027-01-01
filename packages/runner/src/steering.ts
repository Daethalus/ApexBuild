// What the user writes for the agent to read while it works. The backend
// sends the messages over the command stream, again after every reconnect; the
// runtime takes them (`AgentContext.steering`) and says when the model has read
// one. Until then a message stays here, so the next runtime of the
// chain gets it when one fails before replying. One that is never read stays in the
// session's queue and starts a run of its own.
import type { AgentSteering, SteeredText } from "@apex/agent";
import { type AssignedFile, formatBytes } from "@apex/protocol/files";
import type { SteeredMessage } from "@apex/protocol/runner";

import { missingFilesNote } from "./files.ts";

export class Steering implements AgentSteering {
  /** Every message received, so that one sent again is given once. */
  readonly #received = new Set<string>();
  readonly #unread = new Map<string, SteeredText>();
  readonly #listeners = new Set<(message: SteeredText) => void>();
  readonly #restore: (files: AssignedFile[]) => Promise<{ missing: AssignedFile[] }>;
  readonly #log: (...args: unknown[]) => void;
  /** Their files are downloaded one message at a time, which keeps their order. */
  #receiving: Promise<void> = Promise.resolve();

  constructor(opts: {
    /** Download a message's files into the working directory. */
    restore: (files: AssignedFile[]) => Promise<{ missing: AssignedFile[] }>;
    log: (...args: unknown[]) => void;
  }) {
    this.#restore = opts.restore;
    this.#log = opts.log;
  }

  /** A message came from the backend. */
  receive(message: SteeredMessage): void {
    if (this.#received.has(message.id)) return;
    this.#received.add(message.id);
    this.#receiving = this.#receiving.then(async () => {
      const files = message.files ?? [];
      const missing = files.length
        ? await this.#restore(files).then(
            (result) => result.missing,
            () => files
          )
        : [];
      const ready = { id: message.id, text: withFiles(message.text, files, missing) };
      this.#unread.set(ready.id, ready);
      this.#log(`The user sent the agent a message while it works (${message.id}).`);
      for (const take of this.#listeners) this.#give(take, ready);
    });
  }

  listen(take: (message: SteeredText) => void): () => void {
    this.#listeners.add(take);
    for (const message of [...this.#unread.values()]) this.#give(take, message);
    return () => this.#listeners.delete(take);
  }

  /** The agent has read the message: nobody gets it again. */
  read(id: string): void {
    this.#unread.delete(id);
  }

  /** A runtime that can't take it must not keep the others from getting it. */
  #give(take: (message: SteeredText) => void, message: SteeredText) {
    try {
      take(message);
    } catch (err) {
      this.#log(`Giving the agent message ${message.id} failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/** The message as the model reads it: its files are in the working directory by now. */
function withFiles(text: string, files: AssignedFile[], missing: AssignedFile[]): string {
  const there = files.filter((file) => !missing.includes(file));
  const parts = [text];
  if (there.length) {
    const lines = there.map((file) => `- ${file.path} (${file.contentType}, ${formatBytes(file.size)})`);
    parts.push(`Files attached to this message, in your working directory:\n${lines.join("\n")}`);
  }
  if (missing.length) parts.push(missingFilesNote(missing));
  return parts.join("\n\n");
}
