// Files in the sandbox. Before the agent starts, the session's files are
// downloaded into ./attachments/ (`restoreFiles`); the agent reads them with
// its ordinary tools. To send a file back, it calls `send_file`: the runner
// uploads it and attaches it to the reply.
import { randomUUID } from "node:crypto";
import { mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { AgentTool, Confinement } from "@apex/agent";
import { deniedReadPaths, expandHome, insideWorkdir } from "@apex/agent/confine";
import {
  ATTACHMENTS_DIR,
  type AssignedFile,
  contentTypeFor,
  type FileAttachment,
  formatBytes,
  sanitizeFileName,
} from "@apex/protocol/files";

import { type Backend, errorMessage } from "./backend.ts";

/** Downloads in flight at once. */
const RESTORE_CONCURRENCY = 4;

/** What restoring needs from the backend client (a stub in tests). */
export type FileTransfer = Pick<Backend, "downloadFile" | "uploadFile">;

/**
 * Where an assigned file goes: `<workdir>/<file.path>`, which must be a plain
 * name directly inside `<workdir>/attachments`. Null for anything else (the
 * backend never sends that, but the runner doesn't rely on it).
 */
export function restorePath(workdir: string, file: Pick<AssignedFile, "path">): string | null {
  const prefix = `${ATTACHMENTS_DIR}/`;
  if (!file.path.startsWith(prefix)) return null;
  const name = file.path.slice(prefix.length);
  if (!name || name !== sanitizeFileName(name)) return null;
  const root = path.resolve(workdir, ATTACHMENTS_DIR);
  const target = path.resolve(root, name);
  return path.dirname(target) === root ? target : null;
}

/**
 * Download the run's files into `<workdir>/attachments`, a few at a time.
 * A file that fails is skipped and returned, so the agent can be told.
 */
export async function restoreFiles(opts: {
  files: AssignedFile[];
  workdir: string;
  backend: Pick<FileTransfer, "downloadFile">;
  onStep?: (step: string) => void;
  log: (...args: unknown[]) => void;
  signal: AbortSignal;
}): Promise<{ restored: AssignedFile[]; missing: AssignedFile[] }> {
  const restored: AssignedFile[] = [];
  const missing: AssignedFile[] = [];
  if (!opts.files.length) return { restored, missing };
  opts.onStep?.(opts.files.length === 1 ? "Downloading 1 file" : `Downloading ${opts.files.length} files`);
  await mkdir(path.join(opts.workdir, ATTACHMENTS_DIR), { recursive: true });

  const queue = [...opts.files];
  const worker = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      if (opts.signal.aborted) {
        missing.push(file);
        continue;
      }
      const target = restorePath(opts.workdir, file);
      if (!target) {
        opts.log(`Skipping file ${file.id}: invalid path "${file.path}".`);
        missing.push(file);
        continue;
      }
      // Written under a temporary name, so a failed download leaves nothing behind.
      const partial = path.join(path.dirname(target), `.${randomUUID()}.partial`);
      try {
        await opts.backend.downloadFile(file.id, partial, opts.signal);
        await rename(partial, target);
        restored.push(file);
      } catch (err) {
        await rm(partial, { force: true }).catch(() => {});
        opts.log(`Downloading ${file.path} failed: ${errorMessage(err)}`);
        missing.push(file);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(RESTORE_CONCURRENCY, opts.files.length) }, worker)
  );
  if (restored.length) {
    opts.log(`Restored ${restored.length} file(s) into ./${ATTACHMENTS_DIR}.`);
  }
  // In the assignment's order, not the order downloads finished in.
  const order = (a: AssignedFile, b: AssignedFile) => opts.files.indexOf(a) - opts.files.indexOf(b);
  return { restored: restored.sort(order), missing: missing.sort(order) };
}

/** A line for the agent's environment about files that couldn't be downloaded. */
export function missingFilesNote(missing: AssignedFile[]): string {
  if (!missing.length) return "";
  return `These files couldn't be downloaded and are missing from ./${ATTACHMENTS_DIR}/: ${missing
    .map((f) => f.path)
    .join(", ")}. Tell the user if you need them.`;
}

/** Whether `target` is `root` or inside it (both real paths). */
function within(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/**
 * The file `send_file` may upload: an existing regular file, inside the
 * working directory in `workdir` confinement and never in a path guarded
 * mode keeps the agent from reading (unless that path holds the working
 * directory itself). Returns the real path, or an error for the model.
 */
export async function resolveSendable(
  workdir: string,
  input: string,
  confinement: Confinement
): Promise<{ ok: true; path: string; size: number } | { ok: false; error: string }> {
  const absolute = path.resolve(workdir, expandHome(input));
  if (confinement === "workdir") {
    if (!(await insideWorkdir(workdir, absolute))) {
      return { ok: false, error: "You can only send files inside your working directory." };
    }
  }
  let real: string;
  try {
    real = await realpath(absolute);
  } catch {
    return { ok: false, error: `There is no file at ${input}.` };
  }
  if (confinement === "workdir") {
    const realWorkdir = await realpath(workdir);
    for (const denied of deniedReadPaths()) {
      const realDenied = await realpath(denied).catch(() => path.resolve(denied));
      if (within(realDenied, real) && !within(realDenied, realWorkdir)) {
        return { ok: false, error: "That file can't be sent." };
      }
    }
  }
  const info = await stat(real).catch(() => null);
  if (!info) return { ok: false, error: `There is no file at ${input}.` };
  if (!info.isFile()) {
    return {
      ok: false,
      error: info.isDirectory()
        ? `${input} is a directory. Send a file, e.g. an archive of the directory.`
        : `${input} isn't a regular file.`,
    };
  }
  return { ok: true, path: real, size: info.size };
}

/**
 * The `send_file` tool. It uploads the file, then `attach` puts it on the
 * current reply (emitting `file-attached`).
 */
export function sendFileTool(opts: {
  workdir: string;
  confinement: Confinement;
  backend: Pick<FileTransfer, "uploadFile">;
  /** Attach an uploaded file to the run's current reply. */
  attach: (file: FileAttachment) => void;
  role: "manager" | "worker";
}): AgentTool {
  const recipient = opts.role === "worker" ? "your manager, with your report" : "the user, attached to your reply";
  return {
    name: "send_file",
    description: `Send a file from your working directory to ${recipient}: a document, an image, a dataset, an archive. Save it first, then call this with its path. Mention the file in your reply instead of pasting its contents.`,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "The file's path, relative to your working directory (or absolute).",
        },
        name: {
          type: "string",
          description: "Name to show and download it as. Default: the file's own name.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(input, signal) {
      if (typeof input.path !== "string" || !input.path.trim()) {
        return { text: "`path` is required.", isError: true };
      }
      if (input.name !== undefined && typeof input.name !== "string") {
        return { text: "`name` must be a string.", isError: true };
      }
      const resolved = await resolveSendable(opts.workdir, input.path.trim(), opts.confinement);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      // A symlink is sent under its own name, not its target's.
      const linkName = path.basename(path.resolve(opts.workdir, expandHome(input.path.trim())));
      const name = sanitizeFileName(input.name?.trim() || linkName);
      const uploaded = await opts.backend.uploadFile(
        { path: resolved.path, name, size: resolved.size, contentType: contentTypeFor(name) },
        signal
      );
      if (!uploaded.ok) return { text: `Couldn't send "${name}": ${uploaded.error}`, isError: true };
      opts.attach(uploaded.file);
      const where = opts.role === "worker" ? "It goes to your manager with your report." : "It is attached to your reply.";
      return {
        text: `Sent "${uploaded.file.name}" (${formatBytes(uploaded.file.size)}). ${where}`,
        isError: false,
      };
    },
  };
}
