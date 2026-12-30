// A copy of the database from right before an update: an older version can't open
// a database that a newer one has changed (docs/architecture.md §5.10). Only the
// database: an update changes no other file. It is no backup, being on the same disk.
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { dataDirectory } from "./config.ts";

/** The newest ones that stay. */
const KEEP = 2;
const NAME = /^apex-\d{8}T\d{6}Z-sha-[0-9a-f]{12}\.db$/;

/** SQLite makes it, complete with what is still in `apex.db-wal`. In a thread: it takes a while, and the server goes on. */
const COPY = `
  const { DatabaseSync } = require("node:sqlite");
  const { workerData: { from, to } } = require("node:worker_threads");
  const database = new DatabaseSync(from, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 10000");
  database.prepare("VACUUM INTO ?").run(to);
  database.close();
`;

export const copiesDirectory = (): string => path.join(dataDirectory(), "before-update");

/** Copy the database of the build `from`. Gives the copy's path. Of the older copies, the newest stays. */
export async function copyDatabase(from: string, now: Date = new Date()): Promise<string> {
  const source = path.join(dataDirectory(), "apex.db");
  const folder = copiesDirectory();
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);

  // What a copy that was cut off left.
  for (const name of await readdir(folder)) if (name.endsWith(".db.part")) await rm(path.join(folder, name), { force: true });

  const wal = existsSync(`${source}-wal`) ? (await stat(`${source}-wal`)).size : 0;
  const needed = (await stat(source)).size + wal;
  const { bavail, bsize } = await statfs(folder);
  // The new version needs room to work in as well.
  if (bavail * bsize < needed * 2) {
    throw new Error(`The disk is too full to copy the database first: that takes ${Math.ceil(needed / 1e6)} MB, and as much again has to stay free.`);
  }

  const file = path.join(folder, `apex-${now.toISOString().replace(/[-:]|\.\d+/g, "")}-${from}.db`);
  const part = `${file}.part`;
  try {
    await new Promise<void>((resolve, reject) => {
      const thread = new Worker(COPY, { eval: true, workerData: { from: source, to: part } });
      thread.once("error", reject);
      thread.once("exit", (code) => (code ? reject(new Error(`The copy ended with code ${code}.`)) : resolve()));
    });
    await rename(part, file);
  } catch (err) {
    await rm(part, { force: true });
    throw new Error(`The database couldn't be copied: ${(err as Error).message}`, { cause: err });
  }
  const copies = (await readdir(folder)).filter((name) => NAME.test(name)).sort();
  for (const name of copies.slice(0, -KEEP)) await rm(path.join(folder, name), { force: true });
  return file;
}
