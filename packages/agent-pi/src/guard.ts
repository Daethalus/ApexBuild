// Confined file tools for guarded mode. Pi's tool
// factories take `operations`, so every path an operation is given is checked
// with `insideWorkdir` before any filesystem call. The tools keep their usual
// names, descriptions and schemas; only their filesystem access is limited.
import { access, glob, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type EditOperations,
  type FindOperations,
  type GrepOperations,
  type LsOperations,
  type ReadOperations,
  type ToolDefinition,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";

import { insideWorkdir } from "@apex/agent/confine";

/** The built-in tools guarded mode keeps, all confined to the working directory. */
export const GUARDED_TOOL_NAMES = ["read", "write", "edit", "ls", "find", "grep"];

const OUTSIDE = "Outside the working directory.";

/** Throw unless `target` resolves inside the working directory. */
async function check(workdir: string, target: string): Promise<void> {
  if (!(await insideWorkdir(workdir, target))) throw new Error(OUTSIDE);
}

/** `stat` without throwing for a path that doesn't exist. */
async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/** Directories `find` skips, as fd does by default. */
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

/**
 * `find` for a guarded run: matches `pattern` below `searchPath` (already
 * checked) and returns absolute paths, each checked again. Like fd, a pattern
 * without a slash matches file names at any depth. Unlike fd, `.gitignore` is
 * not applied; `node_modules` and `.git` are skipped.
 */
export async function confinedGlob(
  workdir: string,
  pattern: string,
  searchPath: string,
  options: { limit: number }
): Promise<string[]> {
  await check(workdir, searchPath);
  const normalized = pattern.replaceAll("\\", "/");
  // An absolute pattern or one with `..` reaches outside the search path.
  if (path.isAbsolute(normalized) || normalized.split("/").includes("..")) {
    throw new Error(OUTSIDE);
  }
  const effective = normalized.includes("/") ? normalized : `**/${normalized}`;
  const results: string[] = [];
  for await (const entry of glob(effective, {
    cwd: searchPath,
    exclude: (name) => SKIPPED_DIRS.has(path.basename(String(name))),
  })) {
    const absolute = path.resolve(searchPath, String(entry));
    if (!(await insideWorkdir(workdir, absolute))) continue;
    results.push(absolute);
    if (results.length >= options.limit) break;
  }
  return results;
}

/**
 * The built-in file tools for a guarded run. Each tool's `operations` checks
 * the absolute path before it touches the filesystem.
 */
export function guardedToolDefinitions(workdir: string): ToolDefinition<any, any, any>[] {
  const readOperations: ReadOperations = {
    access: async (absolutePath) => {
      await check(workdir, absolutePath);
      await access(absolutePath);
    },
    readFile: async (absolutePath) => {
      await check(workdir, absolutePath);
      return readFile(absolutePath);
    },
  };

  const writeOperations: WriteOperations = {
    mkdir: async (dir) => {
      await check(workdir, dir);
      await mkdir(dir, { recursive: true });
    },
    writeFile: async (absolutePath, content) => {
      await check(workdir, absolutePath);
      await writeFile(absolutePath, content);
    },
  };

  const editOperations: EditOperations = {
    access: async (absolutePath) => {
      await check(workdir, absolutePath);
      await access(absolutePath);
    },
    readFile: async (absolutePath) => {
      await check(workdir, absolutePath);
      return readFile(absolutePath);
    },
    writeFile: async (absolutePath, content) => {
      await check(workdir, absolutePath);
      await writeFile(absolutePath, content);
    },
  };

  const lsOperations: LsOperations = {
    exists: async (absolutePath) => {
      await check(workdir, absolutePath);
      return exists(absolutePath);
    },
    stat: async (absolutePath) => {
      await check(workdir, absolutePath);
      return stat(absolutePath);
    },
    readdir: async (absolutePath) => {
      await check(workdir, absolutePath);
      return readdir(absolutePath);
    },
  };

  // Pi checks the search path through `exists` only when the operations also
  // provide `glob`; without it, it runs fd on any path unchecked. So `find`
  // gets its own glob: the search path is checked, and so is every match, so
  // a link inside the working directory can't list what lies outside.
  const findOperations: FindOperations = {
    exists: async (absolutePath) => {
      await check(workdir, absolutePath);
      return exists(absolutePath);
    },
    glob: (pattern, searchPath, options) => confinedGlob(workdir, pattern, searchPath, options),
  };

  // `grep` runs ripgrep rooted at `searchPath`; the checked root confines it.
  const grepOperations: GrepOperations = {
    isDirectory: async (absolutePath) => {
      await check(workdir, absolutePath);
      return (await stat(absolutePath)).isDirectory();
    },
  };

  return [
    createReadToolDefinition(workdir, { operations: readOperations }),
    createWriteToolDefinition(workdir, { operations: writeOperations }),
    createEditToolDefinition(workdir, { operations: editOperations }),
    createLsToolDefinition(workdir, { operations: lsOperations }),
    createFindToolDefinition(workdir, { operations: findOperations }),
    createGrepToolDefinition(workdir, { operations: grepOperations }),
  ];
}
