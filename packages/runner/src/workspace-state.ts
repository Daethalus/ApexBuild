// What a run leaves in its working directory that exists nowhere else, after
// the last push (docs/runtimes.md §5). The server keeps or deletes the files by
// it, so what can't be told counts as something, and never fails the run.
import { lstat, opendir } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";

import { checkLocalClone, GitError, runGit } from "@apex/git";
import {
  MAX_WORKSPACE_DIRT,
  type RunWorkspaceDirt,
  type RunWorkspaceState,
} from "@apex/protocol/runner";

import { copyWithObjects } from "./git/copies.ts";

/** Can be made again, wherever it is. */
const CACHES = new Set([
  "node_modules", ".cache", ".npm", ".pnpm-store", ".yarn", "__pycache__", ".venv", "venv", ".gradle",
]);
/** The same in a clone. Beside the clones it may be what the user asked for. */
const OUTPUT = new Set([...CACHES, "dist", "build", "out", "target", ".next", ".turbo", "coverage", "tmp"]);

const isClone = (dir: string) => lstat(path.join(dir, ".git")).then(() => true, () => false);

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;

export async function workspaceState(
  workdir: string,
  restored: readonly { path: string }[],
  timeoutMs = 30_000
): Promise<RunWorkspaceState> {
  const attachments = new Set(restored.map((f) => path.resolve(workdir, f.path)));
  const dirty: RunWorkspaceDirt[] = [];
  const stop = new AbortController();
  const deadline = Date.now() + timeoutMs;
  let remaining = 100_000;
  let current = ".";

  function checkTime() {
    if (stop.signal.aborted || Date.now() >= deadline) throw new Error("Timed out");
  }

  // No auth. Disable even implicit lazy fetches in partial clones.
  async function git(cwd: string, args: string[], allowMissing = false) {
    checkTime();
    try {
      const { stdout, stderr } = await runGit(
        ["--no-optional-locks", ...args],
        { cwd, hooksDir: devNull, offline: true, timeoutMs: Math.max(1, deadline - Date.now()), signal: stop.signal }
      );
      if (stderr) throw new Error("Git warning"); // e.g. an unreadable directory
      return stdout;
    } catch (err) {
      if (allowMissing && err instanceof GitError && err.exitCode === 1 && !err.stderr) return "";
      // Don't put command output, config values, or file contents in the report.
      throw new Error(`git ${args[0]} failed`);
    }
  }

  async function inspect(dir: string) {
    const safe = await checkLocalClone(dir, { workdir, hooksDir: devNull, mayBorrow: (objects) => copyWithObjects(objects) !== null });
    if (!safe.ok) throw new Error("Unsafe or unreadable clone");
    const tracked = await git(dir, ["status", "--porcelain=v1", "-uno"]);
    if (tracked) dirty.push({ path: current, kind: "uncommitted", detail: counted(tracked.trimEnd().split("\n").length, "file") });
    const status = await git(dir, ["status", "--porcelain=v1", "-unormal"]);
    if (/^\?\? /m.test(status)) dirty.push({ path: current, kind: "untracked" });
    // HEAD can be unborn (still check other branches), or detached.
    const head = await git(dir, ["rev-parse", "-q", "--verify", "HEAD"], true);
    const count = await git(dir, [
      "rev-list", "--count", ...(head ? ["HEAD"] : []), "--branches", "--not", "--remotes",
    ]);
    if (!/^\d+\s*$/.test(count)) throw new Error("Invalid commit count");
    if (Number(count)) dirty.push({ path: current, kind: "unpushed", detail: counted(Number(count), "commit") });
    if (await git(dir, ["rev-parse", "-q", "--verify", "refs/stash"], true)) {
      dirty.push({ path: current, kind: "stash" });
    }
  }

  async function walk(dir: string, depth: number, inClone: boolean) {
    checkTime();
    current = path.relative(workdir, dir) || ".";
    if (depth <= 4) {
      const marker = await lstat(path.join(dir, ".git")).catch((err) => {
        if (err.code !== "ENOENT") throw err;
      });
      if (marker) {
        await inspect(dir);
        inClone = true;
      }
    }
    if (dirty.length >= MAX_WORKSPACE_DIRT || (inClone && depth >= 4)) return;

    const children: string[] = [];
    for await (const entry of await opendir(dir)) {
      checkTime();
      if (--remaining < 0) throw new Error("Workspace entry limit exceeded");
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // A repository may have any of these names.
        const skip = inClone ? OUTPUT.has(entry.name) || entry.name === ".git" : CACHES.has(entry.name) && !(await isClone(file));
        if (!skip) children.push(entry.name);
      } else if (!inClone && !(entry.isFile() && attachments.has(file))) {
        dirty.push({ path: path.relative(workdir, file), kind: "outside" });
        if (dirty.length >= MAX_WORKSPACE_DIRT) return;
      }
    }
    // Batch siblings to avoid a git process per directory. Git quotes unusual
    // names; when in doubt, inspect those directories rather than skip them.
    for (let i = 0; i < children.length; i += 64) {
      const batch = children.slice(i, i + 64);
      const ignored = inClone
        ? new Set((await git(dir, ["check-ignore", "--", ...batch], true)).split("\n"))
        : new Set<string>();
      for (const name of batch) {
        if (dirty.length >= MAX_WORKSPACE_DIRT) return;
        if (!name.startsWith('"') && ignored.has(name)) continue;
        await walk(path.join(dir, name), depth + 1, inClone);
      }
    }
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      walk(workdir, 0, false),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out")), timeoutMs);
      }),
    ]);
    checkTime();
    return dirty.length ? { clean: false, dirty: dirty.slice(0, MAX_WORKSPACE_DIRT) } : { clean: true };
  } catch (err) {
    const detail = Date.now() >= deadline ? "Timed out"
      : err instanceof Error && !("code" in err) ? err.message : "Unable to read workspace";
    return { clean: false, dirty: [{ path: current, kind: "error", detail: detail.slice(0, 200) }] };
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}
