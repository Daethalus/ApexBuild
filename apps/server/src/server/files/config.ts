// File settings: where files are stored and how large they may be.
import path from "node:path";

import type { FileLimits } from "@apex/protocol/files";

import { dataDirectory } from "../config.ts";

const MIB = 1024 * 1024;
/** Default for APEX_FILES_MAX_MB. */
const DEFAULT_MAX_MB = 50;
/** Most files on one user message. */
export const MAX_FILES_PER_MESSAGE = 10;
/** Most files one run may send with `send_file`. */
export const MAX_FILES_PER_RUN = 20;

function positiveNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.warn(`[files] Ignoring ${name}=${raw}: not a positive number.`);
    return fallback;
  }
  return value;
}

/** Largest file, in bytes, for uploads by users and by agents (APEX_FILES_MAX_MB). */
export function maxFileBytes(): number {
  return Math.floor(positiveNumber("APEX_FILES_MAX_MB", DEFAULT_MAX_MB) * MIB);
}

/** What `GET /api/chat/options` tells the composer. */
export function fileLimits(): FileLimits {
  return { maxBytes: maxFileBytes(), maxPerMessage: MAX_FILES_PER_MESSAGE };
}

/** Most files a run downloads into its sandbox: the newest ones. */
export const MAX_FILES_RESTORED = 50;

/** Uploads not attached to a message after this long are deleted. */
export const UNATTACHED_TTL_MS = 24 * 60 * 60 * 1000;

/** The folder files are kept in: `<data directory>/files`. */
export const filesDirectory = () => path.join(dataDirectory(), "files");
