// Repositories that the workspace's image has ready, with their packages and
// build output (docs/runtimes.md §4): `<root>/<repository's name>`. A new clone
// takes the files over with their times, and git then writes only what changed
// since, so build tools go on from there instead of starting over.
//
// Only files come from the image. What git goes by, the settings and the history,
// is the new clone's own.
import { execFile } from "node:child_process";
import { appendFile, chmod, copyFile, lstat, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { GitError } from "@apex/git";

/** Several GB, onto a slow disk. */
const COPY_TIMEOUT_MS = 15 * 60_000;
/** A command line has a limited length. */
const COPY_BATCH = 500;
const MAX_LISTED = 5;
/** A file of Git LFS that wasn't downloaded is a small text that begins so. */
const LFS_POINTER = "version https://git-lfs";
const LFS_POINTER_BYTES = 1024;

/** Where an image has them. Null when there is no such place, e.g. without containers. */
const preparedRoot = (): string | null => process.env.APEX_PREPARED_WORKSPACE?.trim() || null;

/** The folder the image has for a repository, or null. */
export async function preparedFolder(repository: string): Promise<string | null> {
  const root = preparedRoot();
  if (!root) return null;
  const folder = path.join(root, repository);
  return (await stat(folder).then((info) => info.isDirectory(), () => false)) ? folder : null;
}

export type NewClone = {
  /** Has a `.git`, and no files or index yet. */
  dir: string;
  /** Run git in it. */
  run(args: string[]): Promise<{ stdout: string }>;
  /** What will be checked out. */
  start: string;
  /** Check it out over the files, writing only those that differ from it. */
  checkOut(): Promise<void>;
  signal: AbortSignal;
};

/**
 * Give a new clone the files of the image's folder, and check out over them.
 * Returns what the agent should know. When it rejects, the clone may have any
 * files: `emptyClone` drops them.
 */
export async function takeOver(folder: string, clone: NewClone): Promise<string> {
  const { dir, run, start, signal } = clone;
  // Which files are the repository's, and not output, is in the index. Without it
  // those that were deleted since would stay, and be committed as new ones.
  const index = path.join(folder, ".git", "index");
  if (!(await lstat(index).then((info) => info.isFile(), () => false))) {
    throw new Error("it has no .git (a .dockerignore may leave it out)");
  }
  const { stdout: commit } = await run([`--git-dir=${path.join(folder, ".git")}`, "rev-parse", "--short=7", "HEAD"]);
  const entries = (await readdir(folder)).filter((name) => name !== ".git");
  for (let i = 0; i < entries.length; i += COPY_BATCH) {
    await copy(entries.slice(i, i + COPY_BATCH).map((name) => path.join(folder, name)), dir, signal);
  }
  await copyFile(index, path.join(dir, ".git", "index"));

  const changedSubmodules = await settleSubmodules(clone);
  await dropPointers(clone);
  // Git compares contents once. What is the same as in the index isn't written again, and keeps its time.
  await refresh(run);
  if (await repairModes(clone)) await refresh(run);
  await clone.checkOut();

  const extra = await excludeOutput(clone);
  const notes = [
    `It started from the folder that this workspace's image has ready for it, made at commit ${commit.trim()}: installed packages and build output are in place, and only files that changed since were written. So build incrementally, with the same commands and options as the image's Dockerfile, and don't delete or configure anew what is there.`,
  ];
  if (extra.length) {
    notes.push(`The repository doesn't ignore ${listed(extra)}, which the image made, so .git/info/exclude keeps that out of your commits.`);
  }
  if (changedSubmodules.length) {
    notes.push(`Changed since, so empty now: the ${changedSubmodules.length === 1 ? "submodule" : "submodules"} ${listed(changedSubmodules)}.`);
  }
  return notes.join(" ");
}

/** Back to a clone without files, for an ordinary checkout. */
export async function emptyClone(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    if (name !== ".git") await rm(path.join(dir, name), { recursive: true, force: true });
  }
  for (const name of ["index", "index.lock"]) await rm(path.join(dir, ".git", name), { force: true });
}

/** `cp`, because Node's own copy rounds times, which build tools compare. */
function copy(files: string[], to: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("cp", ["-a", "--", ...files, to], { timeout: COPY_TIMEOUT_MS, signal }, (error, _, stderr) => {
      if (!error) return resolve();
      const reason = String(stderr).trim().split("\n")[0]?.slice(0, 300);
      reject(new Error(error.killed ? "copying it took too long" : `copying it failed: ${reason || error.message}`));
    });
  });
}

async function refresh(run: NewClone["run"]): Promise<void> {
  await run(["update-index", "-q", "--refresh"]).catch((err) => {
    // "Some differ."
    if (!(err instanceof GitError) || err.exitCode !== 1) throw err;
  });
}

/**
 * An image that Docker built on Windows has every file executable. Git would
 * write them all again for that, with new times. True when some were repaired.
 */
async function repairModes({ dir, run }: NewClone): Promise<boolean> {
  const fields = (await run(["diff-files", "-z"])).stdout.split("\0");
  let repaired = false;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [wanted, found] = fields[i]!.slice(1).split(" ");
    if (!wanted?.startsWith("100") || !found?.startsWith("100") || wanted === found) continue;
    const file = path.join(dir, fields[i + 1]!);
    const { mode } = await lstat(file);
    await chmod(file, wanted === "100755" ? mode | 0o111 : mode & ~0o111);
    repaired = true;
  }
  return repaired;
}

/**
 * Images are built from a clone without the files of Git LFS. To git their
 * pointers are unchanged, so they have to go for the checkout to bring the files.
 */
async function dropPointers({ dir, run }: NewClone): Promise<void> {
  const { stdout } = await run(["ls-files", "-z", "--", ":(attr:filter=lfs)"]);
  for (const name of new Set(stdout.split("\0").filter(Boolean))) {
    const file = path.join(dir, name);
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || info.size > LFS_POINTER_BYTES) continue;
    if ((await readFile(file, "utf8")).startsWith(LFS_POINTER)) await rm(file);
  }
}

/**
 * Submodules that the image filled stay, as plain files: their own `.git` points
 * into the image's. One that is at another commit now has to go, as nothing here
 * would bring it up to date. Returns those.
 */
async function settleSubmodules({ dir, run, start }: NewClone): Promise<string[]> {
  if (!(await lstat(path.join(dir, ".gitmodules")).catch(() => null))) return [];
  const { stdout } = await run(["config", "-z", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]).catch((err) => {
    // It names none.
    if (err instanceof GitError && err.exitCode === 1) return { stdout: "" };
    throw err;
  });
  const paths = stdout.split("\0").flatMap((entry) => entry.split("\n")[1] ?? []);
  if (!paths.length) return [];
  /** Commits by path, of `<mode> … <commit>…\t<path>`. */
  const commits = (text: string) =>
    new Map(
      text.split("\0").flatMap((line): [string, string][] => {
        const [about, file] = line.split("\t");
        const commit = about?.startsWith("160000 ") && /\b[0-9a-f]{40,64}\b/.exec(about)?.[0];
        return commit && file ? [[file, commit]] : [];
      })
    );
  const before = commits((await run(["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths])).stdout);
  const now = commits((await run(["ls-tree", "-z", start, "--", ...paths])).stdout);
  const changed: string[] = [];
  for (const [file, commit] of before) {
    const submodule = path.join(dir, file);
    const same = now.get(file) === commit;
    const filled = (await readdir(submodule).catch(() => [])).length > 0;
    await rm(same ? path.join(submodule, ".git") : submodule, { recursive: true, force: true });
    if (same) continue;
    // Like in any new clone.
    if (now.has(file)) await mkdir(submodule, { recursive: true });
    if (now.has(file) && filled) changed.push(file);
  }
  return changed;
}

/**
 * A run's end commits what is new. What the image made besides the repository's
 * files isn't the agent's work, also when no `.gitignore` names it.
 */
async function excludeOutput({ dir, run }: NewClone): Promise<string[]> {
  const { stdout } = await run([
    "ls-files", "--others", "--exclude-standard", "--directory", "--no-empty-directory", "-z",
  ]);
  const extra = stdout.split("\0").filter(Boolean);
  if (!extra.length) return [];
  // From the clone's root, and each as the name it is, not as a pattern.
  const lines = extra
    .filter((name) => !name.includes("\n"))
    .map((name) => `/${name.replace(/[\\*?[\]]/g, "\\$&").replace(/ $/, "\\ ")}`);
  const info = path.join(dir, ".git", "info");
  await mkdir(info, { recursive: true });
  await appendFile(path.join(info, "exclude"), `\n# Made by the workspace's image.\n${lines.join("\n")}\n`);
  return extra;
}

const listed = (names: string[]) =>
  names.length > MAX_LISTED + 1
    ? `${names.slice(0, MAX_LISTED).join(", ")} and ${names.length - MAX_LISTED} more`
    : names.join(", ");
