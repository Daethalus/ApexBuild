// A copy of the database from right before a new version changes it, because an
// older version can't open it afterwards (docs/architecture.md §5.5). It is for going
// back, and no backup: it is on the same disk, and has the database alone.
import { mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import path from "node:path";

import type { Connection } from "./connection.ts";

/** The newest ones that stay. */
const KEEP = 2;
const NAME = /^apex-\d{8}T\d{6}Z-.+\.db$/;

/** `before-update/` beside the database. */
export const copiesFolder = (file: string): string => path.join(path.dirname(file), "before-update");

/**
 * Copy `file`, whose connection this is, as `before-update/apex-<time>-v<version>.db`.
 * Without room for it the update goes on: a server that doesn't start helps nobody, and
 * the update itself changes everything or nothing.
 */
export function keepCopy(connection: Connection, file: string, version: number, now: Date = new Date()): void {
  const folder = copiesFolder(file);
  const copy = path.join(folder, `apex-${now.toISOString().replace(/[-:]|\.\d+/g, "")}-v${version}.db`);
  const part = `${copy}.part`;
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // What a copy that was cut off left.
    for (const name of readdirSync(folder)) if (name.endsWith(".db.part")) rmSync(path.join(folder, name), { force: true });
    const { size } = statSync(file);
    const { bavail, bsize } = statfsSync(folder);
    if (bavail * bsize < size * 2) throw new Error(`that takes ${Math.ceil(size / 1e6)} MB, and as much again has to stay free on the disk`);
    // SQLite writes it, with what is still in `apex.db-wal`.
    connection.raw.prepare("vacuum into ?").run(part);
    renameSync(part, copy);
    console.log(`[database] Updating it from version ${version}. As it was, it is in ${copy}.`);
    const copies = readdirSync(folder).filter((name) => NAME.test(name)).sort();
    for (const name of copies.slice(0, -KEEP)) rmSync(path.join(folder, name), { force: true });
  } catch (err) {
    try {
      rmSync(part, { force: true });
    } catch {
      // The next copy tries again.
    }
    console.error(`[database] Updating it from version ${version} without a copy: ${(err as Error).message}.`);
  }
}
