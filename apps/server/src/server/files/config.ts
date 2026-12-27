// File settings from the environment: where files are stored and how large
// they may be. See docs/files.md and app/.env.example.
import type { FileLimits } from "@apex/protocol/files";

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

/** How long a presigned download URL stays valid. */
export const PRESIGNED_URL_SECONDS = 5 * 60;

export type StorageConfig =
  | { kind: "local"; dir: string }
  | {
      kind: "s3";
      bucket: string;
      endpoint?: string;
      region: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      forcePathStyle: boolean;
      prefix: string;
    };

const env = (name: string) => process.env[name]?.trim() || undefined;

/**
 * Where files are stored: `APEX_FILES_STORAGE` (`local` or `s3`), by default
 * `s3` when `APEX_S3_BUCKET` is set and `local` otherwise. Throws when the
 * choice is invalid or `s3` lacks a bucket.
 */
export function storageConfig(): StorageConfig {
  const bucket = env("APEX_S3_BUCKET");
  const kind = env("APEX_FILES_STORAGE")?.toLowerCase() ?? (bucket ? "s3" : "local");
  if (kind === "local") {
    return { kind, dir: env("APEX_FILES_DIR") ?? ".data/files" };
  }
  if (kind !== "s3") {
    throw new Error(`APEX_FILES_STORAGE must be "local" or "s3", not "${kind}".`);
  }
  if (!bucket) throw new Error("APEX_FILES_STORAGE is s3 but APEX_S3_BUCKET is not set.");
  const prefix = env("APEX_S3_PREFIX")?.replace(/^\/+/, "") ?? "";
  return {
    kind,
    bucket,
    endpoint: env("APEX_S3_ENDPOINT"),
    region: env("APEX_S3_REGION") ?? "auto",
    accessKeyId: env("APEX_S3_ACCESS_KEY_ID"),
    secretAccessKey: env("APEX_S3_SECRET_ACCESS_KEY"),
    forcePathStyle: ["1", "true", "yes"].includes(env("APEX_S3_FORCE_PATH_STYLE")?.toLowerCase() ?? ""),
    prefix: prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix,
  };
}
