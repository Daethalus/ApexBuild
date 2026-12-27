// File storage: where the content of `files` rows lives. Two drivers, chosen by
// the environment (see `./config`): a folder on disk (`./local`) and any
// S3-compatible bucket (`./s3`: Railway Storage Buckets, AWS S3, Cloudflare R2,
// MinIO). Keys are `<workspace id>/<session id>/<file id>`.
import path from "node:path";

import { storageConfig } from "./config.ts";

export interface FileStorage {
  readonly kind: "local" | "s3";
  /** Store `size` bytes from `source` (a local temp file) under `key`. */
  put(key: string, source: string, info: { size: number; contentType: string }): Promise<void>;
  /** The content, or null when the object is missing. */
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
  /**
   * s3: a presigned GET URL whose response has this type and disposition.
   * local: null (the caller streams `get` instead).
   */
  presign(
    key: string,
    info: { contentType: string; disposition: string; expiresIn: number }
  ): Promise<string | null>;
  /** Missing keys are not an error. */
  delete(keys: string[]): Promise<void>;
}

/** The storage isn't configured correctly. File routes answer 503 with the message. */
export class StorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageUnavailableError";
  }
}

const g = globalThis as unknown as {
  __apexFileStorage?: { storage: FileStorage } | { error: string };
};

/**
 * The configured storage, created on first use and shared by every route.
 * Throws `StorageUnavailableError` when the configuration is invalid, so the
 * rest of the app keeps working without files.
 */
export async function fileStorage(): Promise<FileStorage> {
  if (!g.__apexFileStorage) {
    try {
      const config = storageConfig();
      const storage =
        config.kind === "local"
          ? new (await import("./local.ts")).LocalStorage(config.dir)
          : new (await import("./s3.ts")).S3Storage(config);
      g.__apexFileStorage = { storage };
      console.log(
        `[files] Storing files in ${config.kind === "local" ? `the folder ${path.resolve(config.dir)}` : `the bucket ${config.bucket}`}.`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[files] File storage is unavailable: ${message}`);
      g.__apexFileStorage = { error: message };
    }
  }
  const state = g.__apexFileStorage;
  if ("error" in state) {
    throw new StorageUnavailableError(`File storage is unavailable: ${state.error}`);
  }
  return state.storage;
}

/** The storage key of a file. */
export const storageKey = (workspaceId: string, sessionId: string, fileId: string) =>
  `${workspaceId}/${sessionId}/${fileId}`;
