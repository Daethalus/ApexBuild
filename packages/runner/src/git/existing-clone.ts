// A clone that the session's last run left in the working directory: brings it
// up to date without losing anything that exists only there. Uncommitted
// changes, commits that weren't pushed and a merge in progress stay as they
// are, and the agent is told.
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";

import { GitError } from "@apex/git";

/** Git can't read it: a crash cut off whoever wrote it. */
export class BrokenCloneError extends Error {}

export type ExistingClone = {
  dir: string;
  /** The branch the session works on in it. */
  branch: string;
  /** Run git in it. `network` adds the repository's credentials. */
  run(args: string[], options?: { network?: boolean }): Promise<{ stdout: string }>;
  /** Check `branch` out as the remote has it, or start it from its base. Drops what the local one has. */
  checkOutFresh(): Promise<void>;
  signal: AbortSignal;
};

/** What the agent should know about it, or null when it is simply up to date. */
export async function updateClone(clone: ExistingClone): Promise<string | null> {
  const { dir, branch, run, signal } = clone;
  const local = `refs/heads/${branch}`;
  const remote = `refs/remotes/origin/${branch}`;
  const lines = async (args: string[]) => (await run(args)).stdout.split("\n").filter(Boolean);
  const count = async (...revisions: string[]) => Number((await run(["rev-list", "--count", ...revisions, "--"])).stdout);
  /** Exit code 1 is git's "no"; with any other the clone is broken. */
  const quietly = async (args: string[]) => {
    try {
      return (await run(args)).stdout.trim();
    } catch (err) {
      if (err instanceof GitError && err.exitCode === 1) return "";
      throw err;
    }
  };
  const sha = (ref: string) => quietly(["rev-parse", "--verify", "--quiet", ref]);

  let current: string;
  let changes: string[];
  let localSha: string;
  let ownCommits: number;
  let strayCommits: number;
  let unfinished: boolean;
  let cutOff: boolean;
  // Before the fetch: what the remote had when the last run ended says what
  // was never pushed, also when somebody rewrote or deleted the branch since.
  try {
    await removeLocks(path.join(dir, ".git"));
    const head = await sha("HEAD");
    if (head) await run(["cat-file", "-e", "HEAD^{commit}"]);
    current = await quietly(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    unfinished = await inProgress(dir);
    cutOff = head !== "" && !(await exists(path.join(dir, ".git/index")));
    // Its first checkout never ended. The index comes from the commit then, and
    // files that aren't there yet weren't deleted by anybody.
    if (cutOff) await run(["reset", "--quiet"]).catch(() => {});
    changes = await lines(["status", "--porcelain"]);
    if (cutOff) changes = changes.filter((line) => !line.startsWith(" D"));
    localSha = await sha(local);
    ownCommits = localSha ? await count(local, "--not", "--remotes") : 0;
    strayCommits = head && !current ? await count("HEAD", "--not", "--branches", "--remotes") : 0;
  } catch (err) {
    if (signal.aborted) throw err;
    throw new BrokenCloneError(err instanceof Error ? err.message : String(err));
  }

  try {
    await run(["fetch", "--prune", "origin"], { network: true });
  } catch (err) {
    if (signal.aborted) throw err;
    const reason = err instanceof Error ? err.message.trim() : String(err);
    // Not to be used as it is: its missing files would be taken for deleted ones.
    if (cutOff) throw new Error(`its first checkout wasn't complete, and the remote can't be reached (${reason})`);
    return `It couldn't be updated from the remote, so it may be behind (${reason}).`;
  }

  // Writes what is missing and leaves what is there; it complains about that.
  if (cutOff) await run(["checkout-index", "--all", "--quiet"], { network: true }).catch(() => {});

  const notes: string[] = [];
  const uncommitted = `${changes.length} uncommitted ${changes.length === 1 ? "change" : "changes"}`;
  const where = current ? `on ${current}` : "on no branch (HEAD is detached)";
  if (unfinished) return `A merge, rebase or similar is still in progress ${where}. Finish or abort it.`;
  if (current !== branch && (changes.length || strayCommits)) {
    const what = changes.length ? uncommitted : `${strayCommits} ${plural(strayCommits, "commit")} on no branch`;
    return `It is ${where} with ${what}, not on ${branch}.`;
  }
  if (!changes.length && !ownCommits) {
    // Nothing exists only here, so it becomes what a new clone would be.
    if (cutOff || current !== branch || localSha !== (await sha(remote))) await clone.checkOutFresh();
    return null;
  }

  if (current !== branch) await run(["checkout", branch], { network: true });
  if (changes.length) notes.push(uncommitted);
  if (ownCommits) notes.push(`${ownCommits} ${plural(ownCommits, "commit")} that weren't pushed`);
  const behind = (await sha(remote)) ? await count(remote, "--not", local) : 0;
  let moved = "";
  if (behind) {
    // Git refuses when this would touch a changed file.
    const forwarded =
      !ownCommits &&
      (await run(["merge", "--ff-only", remote], { network: true }).then(
        () => true,
        () => false
      ));
    if (!forwarded) moved = ` The remote branch has ${behind} ${plural(behind, "commit")} it doesn't have: merge or rebase before you push.`;
  }
  return `It has ${notes.join(" and ")} on ${branch}.${moved}`;
}

const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);

const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false
  );

async function inProgress(dir: string): Promise<boolean> {
  const names = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"];
  return (await Promise.all(names.map((name) => exists(path.join(dir, ".git", name))))).some(Boolean);
}

/** A git that was killed leaves its locks, and every later one refuses. No other runs here before the agent does. */
async function removeLocks(gitDir: string): Promise<void> {
  const names = (await readdir(gitDir)).filter((name) => name.endsWith(".lock"));
  const refs = path.join(gitDir, "refs");
  for (const entry of await readdir(refs, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && entry.name.endsWith(".lock")) names.push(path.relative(gitDir, path.join(entry.parentPath, entry.name)));
  }
  await Promise.all(names.map((name) => rm(path.join(gitDir, name), { force: true })));
}
