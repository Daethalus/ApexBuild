// The `local` file storage: a folder on disk (`APEX_FILES_DIR`). For
// development and single-machine installs; in a container, keep the folder on
// a persistent volume.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import type { FileStorage } from "./storage.ts";

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT";

export class LocalStorage implements FileStorage {
  readonly kind = "local" as const;
  /** Absolute path of the folder. */
  readonly dir: string;

  constructor(dir: string) {
    this.dir = path.resolve(dir);
  }

  /** The file's path. Refuses keys that would land outside the folder. */
  private pathOf(key: string): string {
    const full = path.resolve(this.dir, key);
    if (!full.startsWith(this.dir + path.sep)) throw new Error(`Invalid storage key: ${key}`);
    return full;
  }

  async put(key: string, source: string): Promise<void> {
    const target = this.pathOf(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Written under a temporary name and renamed, so a reader never sees half a file.
    const partial = `${target}.${randomUUID()}.partial`;
    try {
      await fs.copyFile(source, partial);
      await fs.rename(partial, target);
    } catch (err) {
      await fs.rm(partial, { force: true });
      throw err;
    }
  }

  async get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null> {
    const file = this.pathOf(key);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(file, "r");
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    try {
      const { size } = await handle.stat();
      // The stream owns the handle from here and closes it when done.
      const stream = handle.createReadStream();
      return { body: Readable.toWeb(stream) as ReadableStream<Uint8Array>, size };
    } catch (err) {
      await handle.close();
      throw err;
    }
  }

  async presign(): Promise<string | null> {
    return null;
  }

  async delete(keys: string[]): Promise<void> {
    const folders = new Set<string>();
    for (const key of keys) {
      const file = this.pathOf(key);
      await fs.rm(file, { force: true });
      folders.add(path.dirname(file));
    }
    // Drop the session folders that are now empty; a folder still in use stays.
    for (const folder of folders) {
      await fs.rmdir(folder).catch(() => {});
    }
  }
}
