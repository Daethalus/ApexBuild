// The directories of one run:
//
//   <root>/<owner>/<runId>.<attempt>/work/   the agent's working directory
//   <os temp>/apex-<hash of root>/XXXXXX/    TMP, TEMP and TMPDIR
//
// The temp directory isn't beside `work/` because its path has to be short:
// Claude Code's OS sandbox on Linux keeps Unix sockets in it, whose paths end
// at 108 characters. A data directory in somebody's home is too long already,
// and then guarded agents have no shell.
//
// Both are deleted on destroy, with retries (Windows may hold files open for a
// moment after a kill); anything a crash left is swept after a day.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Sandboxes older than this are no longer in use: the sandbox backstop
 * (`SANDBOX_TIMEOUT_MS` in the backend, a day by default) ends every run, and
 * a live one may keep its directory busy that whole day. Anything older was
 * left by a crash.
 */
export const STALE_MS = 25 * 60 * 60_000;

export type SandboxDirs = {
  /** Holds `work/`. */
  sandboxDir: string;
  work: string;
  tmp: string;
};

/**
 * Create the folder that holds the temp directories of `root`'s runs, private
 * to this user. Its name is predictable, so one another user made first is
 * refused.
 */
export async function createTempRoot(root: string): Promise<string> {
  const hash = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 8);
  const dir = path.join(tmpdir(), `apex-${hash}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error(`${dir} exists and isn't this user's folder. Delete it.`);
  }
  if (process.platform !== "win32") await chmod(dir, 0o700);
  return dir;
}

/** Create the directories of one run. */
export async function createSandboxDirs(options: {
  root: string;
  owner: string;
  runId: string;
  attempt: number;
}): Promise<SandboxDirs> {
  const sandboxDir = path.join(options.root, options.owner, `${options.runId}.${options.attempt}`);
  const work = path.join(sandboxDir, "work");
  await mkdir(work, { recursive: true });
  // Checked again: something may have emptied the OS's temp folder since the start.
  const tempRoot = await createTempRoot(options.root);
  return { sandboxDir, work, tmp: await mkdtemp(tempRoot + path.sep) };
}

/**
 * Delete a directory of a run. Retries while a just-killed tree holds files
 * open. Returns false when it is still there.
 */
export async function removeSandboxDir(dir: string): Promise<boolean> {
  try {
    // Node waits retryDelay ms longer on each retry: 250 + 500 + … + 1500 ≈ 5 s.
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Startup cleanup: delete the directories in `parent` last changed more than a
 * day ago, and `parent` itself when it is empty. Returns what it removed.
 */
export async function sweepStaleDirs(parent: string, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  for (const entry of await readdir(parent).catch(() => [] as string[])) {
    const dir = path.join(parent, entry);
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory() || now - info.mtimeMs < STALE_MS) continue;
    if (await removeSandboxDir(dir)) removed.push(dir);
  }
  await rmdir(parent).catch(() => {});
  return removed;
}
