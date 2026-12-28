// A clone is untrusted: the agent controls its working directory, including
// `.git`. In guarded mode the runner itself isn't confined, so a hook, filter
// or fsmonitor command planted in `.git` would run outside the sandbox, with
// the token in its environment. Before running any git command in a clone,
// the runner checks that git can only read the repository, not run code from
// it.
import { lstat, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { insideWorkdir } from "@apex/agent/confine";

import { runGit } from "./run.ts";

export type CheckCloneOptions = {
  /** The agent's working directory: no clone may resolve outside it. */
  workdir: string;
  /** The repository's normalized HTTPS URL. */
  url: string;
  /** The runner's empty hooks directory. Optional for read-only checks. */
  hooksDir?: string;
  /**
   * Whether the clone may borrow objects from this directory: the worker's own
   * copy of the repository, which the agent can't write to. Default: from none.
   */
  mayBorrow?: (objects: string) => boolean;
};

export type CloneCheck = { ok: true } | { ok: false; problem: string };

/** Config names a clone may contain. Anything else can run code or point elsewhere. */
const ALLOWED_CONFIG = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "core.symlinks",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.autocrlf",
  "core.eol",
  // Husky sets it in every repository it is installed in. It names no command of
  // its own, and `gitEnv` replaces it for all git commands that run here.
  "core.hookspath",
  "core.safecrlf",
  "extensions.partialclone",
  "extensions.objectformat",
  "remote.origin.url",
  "remote.origin.fetch",
  "remote.origin.promisor",
  "remote.origin.partialclonefilter",
  "user.name",
  "user.email",
  "pull.rebase",
  "merge.conflictstyle",
  "rerere.enabled",
  "gc.auto",
]);

const BRANCH_CONFIG = /^branch\..+\.(remote|merge|rebase)$/;

const isAllowedBareKey = (key: string) => {
  const lower = key.toLowerCase();
  return ALLOWED_CONFIG.has(lower) || BRANCH_CONFIG.test(lower);
};

/**
 * Check that `dir` is a clone of `url` inside `workdir`, with no config that
 * could make git run something or read another repository. Never runs a hook
 * itself: `git config --local --list` only reads config, and `gitEnv`'s
 * overrides (hooks path, fsmonitor, protocols) apply to it too.
 */
export async function checkClone(
  dir: string,
  options: CheckCloneOptions
): Promise<CloneCheck> {
  return inspectClone(dir, options, options.url);
}

/** For offline workspace inspection only: a git init need not have an origin. */
export function checkLocalClone(dir: string, options: Omit<CheckCloneOptions, "url">) {
  return inspectClone(dir, options, null);
}

async function inspectClone(
  dir: string,
  options: Omit<CheckCloneOptions, "url">,
  expectedUrl: string | null
): Promise<CloneCheck> {
  const absolute = path.resolve(options.workdir, dir);
  if (!(await insideWorkdir(options.workdir, absolute))) {
    return { ok: false, problem: `${display(dir)} is outside the working directory.` };
  }

  let stats;
  try {
    stats = await lstat(absolute);
  } catch {
    return { ok: false, problem: `${display(dir)} doesn't exist.` };
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    return { ok: false, problem: `${display(dir)} isn't a directory.` };
  }

  const gitDir = path.join(absolute, ".git");
  if (!(await insideWorkdir(options.workdir, gitDir))) {
    return { ok: false, problem: `${display(dir)}/.git is outside the working directory.` };
  }
  const gitStats = await lstat(gitDir).catch(() => undefined);
  if (!gitStats?.isDirectory() || gitStats.isSymbolicLink()) {
    return {
      ok: false,
      problem: `${display(dir)}/.git isn't a real directory. Remove it and clone again.`,
    };
  }

  // Alternates let git read objects from another repository on the machine.
  const borrowed = await borrowedFrom(gitDir);
  if (borrowed.length && !(borrowed.length === 1 && options.mayBorrow?.(borrowed[0]))) {
    return {
      ok: false,
      problem: `${display(dir)}/.git/objects/info/alternates points at another repository. Remove it and clone again.`,
    };
  }

  const hooksDir = options.hooksDir ?? path.join(os.tmpdir(), "apex-empty-hooks");
  let output: string;
  try {
    ({ stdout: output } = await runGit(["--no-pager", "config", "--local", "--list"], {
      cwd: absolute,
      hooksDir,
      timeoutMs: 10_000,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, problem: `${display(dir)}/.git/config can't be read: ${message}` };
  }

  let origin: string | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf("=");
    const key = (separator === -1 ? line : line.slice(0, separator)).trim();
    const value = separator === -1 ? "" : line.slice(separator + 1);
    if (!key) continue;
    if (!isAllowedBareKey(key)) {
      return {
        ok: false,
        problem: `${display(dir)}/.git/config has settings the runner won't run with: ${key}. Remove them and try again.`,
      };
    }
    if (key.toLowerCase() === "remote.origin.url") {
      // More than one URL would let a later one differ from the one checked.
      if (origin !== undefined) {
        return {
          ok: false,
          problem: `${display(dir)}/.git/config has more than one remote.origin.url. Remove them and clone again.`,
        };
      }
      origin = value;
    }
  }

  if (expectedUrl !== null && (!origin || normalize(origin) !== normalize(expectedUrl))) {
    return {
      ok: false,
      problem: `${display(dir)} is a clone of ${origin ?? "another repository"}, not ${expectedUrl}.`,
    };
  }
  return { ok: true };
}

/**
 * The directories a repository borrows objects from, by its
 * `objects/info/alternates`: one per line. What isn't an ordinary, short file
 * counts as one that nobody allows.
 */
export async function borrowedFrom(gitDir: string): Promise<string[]> {
  const file = path.join(gitDir, "objects", "info", "alternates");
  const stats = await lstat(file).catch(() => undefined);
  if (!stats) return [];
  if (!stats.isFile() || stats.size > 64 * 1024) return [""];
  const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
  // An empty one is still not what `git clone` leaves.
  return lines.length ? lines : [""];
}

const display = (dir: string) => path.basename(path.resolve(dir)) || ".";

const normalize = (url: string) => url.trim().replace(/\/+$/, "");
