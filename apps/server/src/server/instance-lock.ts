// One process per data directory: two would each run every queued run, and
// settle each other's as left behind. The lock is an open transaction on a
// small SQLite file, so the operating system frees it when the process dies,
// however it dies.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Take the lock on `directory`; returns the function that frees it. Throws when another process has it. */
export function lockDataDirectory(directory: string): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(path.join(directory, "apex.lock"), { timeout: 0 });
  try {
    lock.exec("begin exclusive");
  } catch (err) {
    lock.close();
    if ((err as { errcode?: number }).errcode === 5) {
      throw new Error(`Another ApexBuild server is already using ${directory}.`);
    }
    throw err;
  }
  return () => {
    if (lock.isOpen) lock.close();
  };
}
