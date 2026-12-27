// Says what to do when the start fails because the server can't write to its
// data directory. SQLite itself only says "unable to open database file".
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const DENIED = new Set(["EACCES", "EPERM", "EROFS"]);
/** SQLITE_PERM, SQLITE_READONLY and SQLITE_CANTOPEN. */
const SQLITE_DENIED = new Set([3, 8, 14]);
const DATABASE_FILES = ["apex.db", "apex.db-wal", "apex.db-shm", "apex.lock"];

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code ?? "";

/** Why `directory` or a database file in it can't be written, else null. */
function denial(directory: string, failure: unknown): string | null {
  const probe = path.join(directory, `.write-test-${process.pid}`);
  try {
    writeFileSync(probe, "");
    rmSync(probe, { force: true });
  } catch (err) {
    // A folder that couldn't be created isn't there to try.
    const code = codeOf(err) === "ENOENT" ? codeOf(failure) : codeOf(err);
    return DENIED.has(code) ? code : null;
  }
  // The folder may be fine and a file in it another user's.
  for (const name of DATABASE_FILES) {
    try {
      closeSync(openSync(path.join(directory, name), "r+"));
    } catch (err) {
      if (DENIED.has(codeOf(err))) return codeOf(err);
    }
  }
  return null;
}

/** `user` is undefined on Windows, which has no user ids. */
export function unwritableMessage(
  directory: string,
  code: string,
  user: { uid: number; gid: number } | undefined
): string {
  const who = user ? `, which runs as user ${user.uid},` : "";
  const what = `The server${who} can't write to its data folder ${directory}`;
  if (code === "EROFS") return `${what}: it is read-only. Make it writable, then start again.`;
  if (!user) return `${what}. Give its account write access to the folder and everything in it, then start again.`;
  return (
    `${what}. Run \`sudo chown -R ${user.uid}:${user.gid} "${directory}"\` ` +
    "(in Docker: on the host's folder mounted there), then start again."
  );
}

/** The error to stop the start with: `err` itself unless the data directory is why. */
export function explainDataDirectoryError(err: unknown, directory: string): unknown {
  const sqlite = (err as { errcode?: number } | null)?.errcode;
  if (!DENIED.has(codeOf(err)) && !SQLITE_DENIED.has((sqlite ?? 0) & 0xff)) return err;
  const code = denial(directory, err);
  if (!code) return err;
  const uid = process.getuid?.();
  const user = uid === undefined ? undefined : { uid, gid: process.getgid!() };
  return new Error(unwritableMessage(directory, code, user), { cause: err });
}
