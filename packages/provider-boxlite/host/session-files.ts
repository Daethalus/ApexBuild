// The sessions' working directories between runs (docs/runtimes.md §5):
//
//   live/<session>            as an agent left it, mounted at /workspace
//   packed/<session>.tar.zst  compacted
//   tmp/                      unfinished work, deleted at the start
//
// An agent wrote what is in there and can have made it hostile. So nothing in
// it is ever opened, run or followed: `tar`, `du` and `rm` walk it, and names
// from it never reach this process.
//
// A session has one good copy at any time. Where both exist after a crash, the
// directory is right: it is only moved away once its archive is complete, and an
// archive is only deleted once the directory made from it is.
//
// The helper has them while there are sandboxes. When they are turned off, the
// same code runs in an ordinary container (session-files-command.ts).
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { PassThrough, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createZstdCompress, createZstdDecompress } from "node:zlib";

import type { HelperSession, SessionAction } from "../src/protocol.ts";
import { all, messageOf, remove, run, syncPath } from "./files.ts";

const SESSION_ID = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const PACKED = ".tar.zst";

type Entry = {
  state: "ready" | "compacted";
  bytes?: number;
  /** A run has it. */
  held?: boolean;
  /** Being packed or deleted. A run that wants it stops the packing. */
  work?: { done: Promise<void>; abort: AbortController };
};

export class SessionFiles {
  readonly #root: string;
  readonly #log: (...args: unknown[]) => void;
  readonly #entries = new Map<string, Entry>();
  #counter = 0;
  #measuring: Promise<void> = Promise.resolve();

  private constructor(root: string, log: (...args: unknown[]) => void) {
    this.#root = root;
    this.#log = log;
  }

  static async open(root: string, log: (...args: unknown[]) => void): Promise<SessionFiles> {
    const files = new SessionFiles(root, log);
    await remove(path.join(root, "tmp"));
    for (const name of ["live", "packed", "tmp"]) await mkdir(path.join(root, name), { recursive: true });
    for (const name of await readdir(path.join(root, "packed"))) {
      const id = name.endsWith(PACKED) ? name.slice(0, -PACKED.length) : "";
      if (!SESSION_ID.test(id)) continue;
      files.#entries.set(id, { state: "compacted", bytes: (await stat(files.#packed(id))).size });
    }
    for (const id of await readdir(path.join(root, "live"))) {
      if (!SESSION_ID.test(id)) continue;
      if (files.#entries.has(id)) await unlink(files.#packed(id));
      files.#entries.set(id, { state: "ready" });
      files.#measure(id);
    }
    return files;
  }

  list(): HelperSession[] {
    return [...this.#entries].map(([sessionId, { state, bytes, held, work }]) => ({
      sessionId,
      state,
      ...(bytes !== undefined && { bytes }),
      ...((held || work) && { busy: true }),
    }));
  }

  /** Free space on the disk. */
  async freeBytes(): Promise<number> {
    const { bavail, bsize } = await statfs(this.#root);
    return bavail * bsize;
  }

  /** Once every size that can be known is. */
  measured(): Promise<void> {
    return this.#measuring;
  }

  /** The session's directory, for one run at a time. Unpacks it, or makes an empty one. */
  async acquire(id: string, signal: AbortSignal, progress: (text: string) => void): Promise<{ directory: string; release(): void }> {
    if (!SESSION_ID.test(id)) throw new Error("That isn't a session's id.");
    // Its files are still whole while it is packed. A deletion has to end first.
    for (let entry = this.#entries.get(id); entry?.work; entry = this.#entries.get(id)) {
      entry.work.abort.abort();
      await entry.work.done;
    }
    signal.throwIfAborted();
    const entry: Entry = this.#entries.get(id) ?? { state: "ready", bytes: 0 };
    if (entry.held) throw new Error("Another run is using this session's files.");
    entry.held = true;
    const known = this.#entries.has(id);
    this.#entries.set(id, entry);
    try {
      if (entry.state === "compacted") {
        progress("Unpacking the session's files");
        try {
          await this.#unpack(id, signal);
        } catch (error) {
          if (!(error instanceof DamagedArchive)) throw error;
          // They are a cache: better to clone again than never to run again.
          this.#log(`The packed files of session ${id} are damaged; it starts without them.`);
          await mkdir(this.#live(id));
          await unlink(this.#packed(id));
        }
        entry.state = "ready";
      } else if (!known) {
        await mkdir(this.#live(id));
      }
    } catch (error) {
      entry.held = false;
      if (!known) this.#entries.delete(id);
      throw error;
    }
    let released = false;
    return {
      directory: this.#live(id),
      release: () => {
        if (released) return;
        released = true;
        entry.held = false;
        this.#measure(id);
      },
    };
  }

  /** One after the other. What is in use, or fails, is left as it is: the server asks again. */
  async apply(actions: readonly SessionAction[], signal: AbortSignal): Promise<void> {
    for (const { sessionId: id, action } of actions) {
      if (signal.aborted) return;
      const entry = this.#entries.get(id);
      if (!entry || entry.held || entry.work) continue;
      if (action === "compact" && entry.state !== "ready") continue;
      const abort = new AbortController();
      // Not the caller's signal: a deletion that was begun is ended.
      const work = action === "compact" ? this.#pack(id, entry, abort.signal) : this.#delete(id, entry);
      const done = work
        .catch((error) => {
          if (!abort.signal.aborted) this.#log(`Couldn't ${action} the files of session ${id}: ${messageOf(error)}`);
        })
        .then(() => {
          entry.work = undefined;
        });
      entry.work = { done, abort };
      await done;
    }
  }

  #live = (id: string) => path.join(this.#root, "live", id);
  #packed = (id: string) => path.join(this.#root, "packed", id + PACKED);
  #temporary = () => path.join(this.#root, "tmp", String(++this.#counter));

  async #delete(id: string, entry: Entry) {
    // A failed compaction can have left an archive beside the directory. It must
    // not come back as the session's files at the next start.
    if (entry.state === "ready") await rm(this.#packed(id), { force: true });
    // Moved away first, so a crash can't leave half a directory in its place.
    const target = this.#temporary();
    await rename(entry.state === "ready" ? this.#live(id) : this.#packed(id), target);
    this.#entries.delete(id);
    await remove(target);
  }

  async #pack(id: string, entry: Entry, signal: AbortSignal) {
    const temporary = this.#temporary();
    try {
      const written = createHash("sha256");
      const compress = createZstdCompress({ params: { [constants.ZSTD_c_checksumFlag]: 1 } });
      const input = hashing(written);
      await all([
        run("tar", ["--create", "--file=-", "--one-file-system", "--sparse", "--numeric-owner", "--directory", this.#live(id), "."], {
          output: input,
          signal,
        }),
        pipeline(input, compress, createWriteStream(temporary, { mode: 0o600 }), { signal }),
      ]);
      await syncPath(temporary);
      // Read back what is on the disk, and compare it with what tar gave.
      const read = createHash("sha256");
      await pipeline(
        createReadStream(temporary),
        createZstdDecompress(),
        new Writable({ write: (chunk, _encoding, done) => (read.update(chunk), done()) }),
        { signal },
      );
      if (read.digest("hex") !== written.digest("hex")) throw new Error("the archive couldn't be read back");
      const { size } = await stat(temporary);
      signal.throwIfAborted();
      await rename(temporary, this.#packed(id));
      await syncPath(path.dirname(this.#packed(id)));
      // From here on the archive is the good copy.
      const old = this.#temporary();
      await rename(this.#live(id), old);
      entry.state = "compacted";
      entry.bytes = size;
      await remove(old);
    } catch (error) {
      await remove(temporary).catch(() => {});
      throw error;
    }
  }

  async #unpack(id: string, signal: AbortSignal) {
    const temporary = this.#temporary();
    try {
      // A new, empty directory: nothing an archive links to exists in it yet,
      // and tar only makes links that lead out of it after everything else.
      await mkdir(temporary);
      const tar = new PassThrough();
      await all([
        pipeline(createReadStream(this.#packed(id)), createZstdDecompress(), tar, { signal }),
        run("tar", ["--extract", "--file=-", "--preserve-permissions", "--numeric-owner", "--directory", temporary], {
          input: tar,
          signal,
        }),
      ]);
      // All of it on the disk before the archive goes.
      await run("sync", ["--file-system", temporary]);
      await rename(temporary, this.#live(id));
      await syncPath(path.dirname(this.#live(id)));
      await unlink(this.#packed(id));
    } catch (error) {
      await remove(temporary).catch(() => {});
      signal.throwIfAborted();
      if (/^(ZSTD|Z_|ERR_ZSTD)/.test((error as NodeJS.ErrnoException).code ?? "")) throw new DamagedArchive();
      throw new Error(`The session's files couldn't be unpacked: ${messageOf(error)}`);
    }
  }

  /** One at a time and in its own time: with many files this takes a while. */
  #measure(id: string) {
    this.#measuring = this.#measuring.then(async () => {
      const entry = this.#entries.get(id);
      if (!entry || entry.held || entry.work || entry.state !== "ready") return;
      try {
        const bytes = Number.parseInt(await run("du", ["--summarize", "--block-size=1", "--one-file-system", "--", this.#live(id)]));
        if (entry.state === "ready") entry.bytes = bytes;
      } catch {
        // Taken away meanwhile, or by a run that changed it under `du`. The old size stays.
      }
    });
  }
}

class DamagedArchive extends Error {}

function hashing(hash: ReturnType<typeof createHash>) {
  return new Transform({
    transform(chunk, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
}
