// The worker's copies of repositories (docs/runtimes.md §5): bare, complete and
// read-only in the run's sandbox, each at `<root>/<repository id>/repository.git`.
// A clone borrows its objects from there and downloads only what is missing.
import { lstat, opendir } from "node:fs/promises";
import path from "node:path";

import { borrowedFrom } from "@apex/git";
import { MAX_WORKSPACE_COPIES } from "@apex/protocol/runner";

/** Where the provider puts them. Null when it has none, e.g. without containers. */
export const copiesRoot = (): string | null => process.env.APEX_REPOSITORY_COPIES?.trim() || null;

const REPOSITORY_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The copy of a repository, whether it is there or not. */
export const copyOf = (id: string | undefined, root = copiesRoot()): string | null =>
  root && id && REPOSITORY_ID.test(id) ? path.join(root, id, "repository.git") : null;

/** Whose copy a directory of objects is; null for anything else. */
export function copyWithObjects(objects: string, root = copiesRoot()): string | null {
  const id = root ? path.relative(root, objects).split(path.sep)[0] : "";
  const copy = copyOf(id, root);
  return copy && path.join(copy, "objects") === path.normalize(objects) ? id : null;
}

/** Can be made again, and too large to look through. */
const SKIPPED = new Set(["node_modules", ".git", ".cache", ".npm", ".pnpm-store", ".yarn", "__pycache__", ".venv", "venv", ".gradle"]);
const MAX_DEPTH = 4;

/**
 * From whose copies the clones in a working directory borrow, also those the
 * agent made or moved. Undefined when that can't be told for sure: the server
 * keeps every copy then, because a clone without its copy is broken.
 */
export async function borrowedCopies(workdir: string, timeoutMs = 10_000): Promise<string[] | undefined> {
  const root = copiesRoot();
  if (!root) return undefined;
  const deadline = Date.now() + timeoutMs;
  const found = new Set<string>();
  let remaining = 100_000;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (Date.now() > deadline) throw new Error("It takes too long.");
    // An ordinary clone, and a bare one.
    for (const gitDir of [path.join(dir, ".git"), dir]) {
      for (const objects of await borrowedFrom(gitDir)) {
        const id = copyWithObjects(objects, root);
        if (id) found.add(id);
      }
    }
    if (depth === MAX_DEPTH) return;
    const children: string[] = [];
    for await (const entry of await opendir(dir)) {
      if (--remaining < 0) throw new Error("There is too much to look through.");
      if (!entry.isDirectory()) continue;
      // `node_modules` may be what a repository is called.
      const child = path.join(dir, entry.name);
      if (!SKIPPED.has(entry.name) || (await isClone(child))) children.push(child);
    }
    for (const child of children) await walk(child, depth + 1);
  };
  try {
    await walk(workdir, 0);
  } catch {
    return undefined;
  }
  return found.size > MAX_WORKSPACE_COPIES ? undefined : [...found].sort();
}

const isClone = (dir: string) => lstat(path.join(dir, ".git")).then(() => true, () => false);
