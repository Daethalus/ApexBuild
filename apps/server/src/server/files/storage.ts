// File storage: where the content of `files` rows and session transcripts
// lives. Keys are `<workspace id>/<session id>/<file id>`.
import { filesDirectory } from "./config.ts";
import { LocalStorage } from "./local.ts";

export interface FileStorage {
  /** Store `size` bytes from `source` (a local temp file) under `key`. */
  put(key: string, source: string, info: { size: number; contentType: string }): Promise<void>;
  /** The content, or null when the object is missing. */
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
  /** Missing keys are not an error. */
  delete(keys: string[]): Promise<void>;
}

let storage: LocalStorage | undefined;

/** The files folder of this data directory. */
export async function fileStorage(): Promise<FileStorage> {
  if (storage?.dir !== filesDirectory()) storage = new LocalStorage(filesDirectory());
  return storage;
}

/** The storage key of a file. */
export const storageKey = (workspaceId: string, sessionId: string, fileId: string) =>
  `${workspaceId}/${sessionId}/${fileId}`;
