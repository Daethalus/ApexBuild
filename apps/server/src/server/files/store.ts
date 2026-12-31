// Files in sessions: uploads, access checks, attaching files to messages, the
// files a run restores, and cleanup. The content is in the file storage
// (`./storage`); the `files` table holds what the app needs to find it.
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Readable } from "node:stream";

import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import {
  ATTACHMENTS_DIR,
  type AssignedFile,
  contentTypeFor,
  type FileAttachment,
  isContentType,
  sanitizeFileName,
} from "@apex/protocol/files";
import type { ChatMessage } from "@apex/protocol/sessions";

import { db, isUuid, type Tx } from "../db/index.ts";
import { type FileRow, files, queuedMessages, type RunRow, runTranscripts, sessions } from "../db/schema.ts";
import { readableBy, writableBy } from "../session-access.ts";
import { workspaceRole } from "../workspaces-store.ts";
import {
  MAX_FILES_PER_MESSAGE,
  MAX_FILES_PER_RUN,
  MAX_FILES_RESTORED,
  maxFileBytes,
  UNATTACHED_TTL_MS,
} from "./config.ts";
import { fileStorage, storageKey } from "./storage.ts";

/** A file request that can't be served. `status` is the HTTP status to answer with. */
export class FileError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "FileError";
  }
}

export const toAttachment = (row: Pick<FileRow, "id" | "name" | "contentType" | "size">): FileAttachment => ({
  id: row.id,
  name: row.name,
  contentType: row.contentType,
  size: row.size,
});

/** What an upload request says about the file. */
export type UploadRequest = {
  /** The `name` query parameter. */
  name: string | null;
  /** The `Content-Type` header. */
  contentType: string | null;
  /** The `Content-Length` header. */
  contentLength: string | null;
  body: ReadableStream<Uint8Array> | null;
};

export const uploadRequest = (request: Request): UploadRequest => ({
  name: new URL(request.url).searchParams.get("name"),
  contentType: request.headers.get("content-type"),
  contentLength: request.headers.get("content-length"),
  body: request.body,
});

/**
 * The type to store: the one the client sent, without parameters, unless it
 * is missing or generic; then the one the name suggests.
 */
function storedContentType(sent: string | null, name: string): string {
  const essence = sent?.split(";")[0].trim().toLowerCase() ?? "";
  if (!essence || essence === "application/octet-stream" || !isContentType(essence)) {
    return contentTypeFor(name);
  }
  return essence;
}

const tooLarge = (maxBytes: number) =>
  new FileError(`The file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`, 413);

/**
 * Stream the body into a temporary file, counting bytes; nothing is held in
 * memory. 413 as soon as it passes `maxBytes` (the partial file is removed).
 */
export async function receive(upload: UploadRequest, maxBytes: number) {
  const declared = upload.contentLength === null ? NaN : Number(upload.contentLength);
  if (declared > maxBytes) throw tooLarge(maxBytes);
  if (!upload.body) throw new FileError("The request has no body.", 400);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "apex-upload-"));
  const file = path.join(dir, "content");
  const cleanup = () => fs.rm(dir, { recursive: true, force: true });
  let size = 0;
  try {
    await pipeline(
      Readable.fromWeb(upload.body as NodeReadableStream<Uint8Array>),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          done(size > maxBytes ? tooLarge(maxBytes) : null, chunk);
        },
      }),
      createWriteStream(file)
    );
  } catch (err) {
    await cleanup();
    if (err instanceof FileError) throw err;
    throw new FileError("The upload was interrupted.", 400);
  }
  return { file, size, cleanup };
}

/**
 * Store an upload and insert its row. The object is written first; if the
 * row can't be inserted (the session was deleted meanwhile), it is removed.
 */
async function store(
  upload: UploadRequest,
  target: { workspaceId: string; sessionId: string; runId: string | null },
  insert: (row: typeof files.$inferInsert) => Promise<void>
): Promise<FileAttachment> {
  const storage = await fileStorage();
  const name = sanitizeFileName(upload.name ?? "");
  const contentType = storedContentType(upload.contentType, name);
  const received = await receive(upload, maxFileBytes());
  const id = randomUUID();
  const key = storageKey(target.workspaceId, target.sessionId, id);
  try {
    await storage.put(key, received.file, { size: received.size, contentType });
    const row = {
      id,
      workspaceId: target.workspaceId,
      sessionId: target.sessionId,
      runId: target.runId,
      name,
      contentType,
      size: received.size,
      storageKey: key,
    };
    try {
      await insert(row);
    } catch (err) {
      await storage.delete([key]).catch(() => {});
      throw err;
    }
    return toAttachment(row);
  } finally {
    await received.cleanup();
  }
}

/**
 * `POST /api/sessions/:id/files`: the user uploads a file to one of their
 * chat sessions. It isn't on a message until a message is sent with its id.
 */
export async function uploadUserFile(
  sessionId: string,
  user: { userId: string; workspaceId: string },
  upload: UploadRequest
): Promise<FileAttachment> {
  if (!isUuid(sessionId)) throw new FileError("Session not found", 404);
  const [session] = await db()
    .select({ kind: sessions.kind })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.workspaceId, user.workspaceId),
        writableBy(user.userId)
      )
    );
  if (!session) throw new FileError("Session not found", 404);
  if (session.kind === "subagent") throw new FileError("Subagent sessions are read-only.", 409);
  if (session.kind === "workflow") throw new FileError("Workflow transcripts are read-only.", 409);
  if (session.kind === "director") throw new FileError("The director doesn't take files.", 409);
  return store(upload, { workspaceId: user.workspaceId, sessionId, runId: null }, async (row) => {
    try {
      await db().insert(files).values(row);
    } catch {
      // The session was deleted while the file was uploading.
      throw new FileError("Session not found", 404);
    }
  });
}

/**
 * `POST /api/runner/runs/:id/files`: a run sends a file (`send_file`). It goes
 * into the run's session; the runner then attaches it to its reply with a
 * `file-attached` event.
 */
export async function uploadRunFile(run: RunRow, upload: UploadRequest): Promise<FileAttachment> {
  const limitReached = new FileError(
    `This run already sent ${MAX_FILES_PER_RUN} files, the most one reply can have.`,
    429
  );
  if ((await countRunFiles(db(), run.id)) >= MAX_FILES_PER_RUN) throw limitReached;
  const [session] = await db()
    .select({ workspaceId: sessions.workspaceId })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  if (!session) throw new FileError("Run not found", 404);
  // An account-level session with no workspace anchor doesn't take files.
  if (!session.workspaceId) throw new FileError("This session doesn't take files.", 400);
  return store(
    upload,
    { workspaceId: session.workspaceId, sessionId: run.sessionId, runId: run.id },
    async (row) => {
      await db().transaction(async (tx) => {
        // Counted again inside the transaction, for uploads that ran in parallel.
        if ((await countRunFiles(tx, run.id)) >= MAX_FILES_PER_RUN) throw limitReached;
        await tx.insert(files).values(row);
      });
    }
  );
}

async function countRunFiles(tx: Tx | ReturnType<typeof db>, runId: string) {
  const [row] = await tx
    .select({ n: sql<number>`count(*)` })
    .from(files)
    .where(eq(files.runId, runId));
  return row?.n ?? 0;
}

/**
 * The file behind `GET /api/files/:id`: the user must own its session and
 * still be a member of its workspace. Null otherwise (a 404, never a 403, so
 * ids can't be probed).
 */
export async function fileForUser(id: string, userId: string): Promise<FileRow | null> {
  if (!isUuid(id)) return null;
  const [row] = await db()
    .select({ file: files })
    .from(files)
    .innerJoin(sessions, eq(sessions.id, files.sessionId))
    .where(and(eq(files.id, id), readableBy(userId)));
  if (!row) return null;
  return (await workspaceRole(userId, row.file.workspaceId)) ? row.file : null;
}

/**
 * The file behind `GET /api/runner/runs/:id/files/:fileId`: only one the run
 * was assigned, or one on a message the user sent its agent while it works.
 */
export async function fileForRun(run: RunRow, fileId: string): Promise<FileRow | null> {
  if (!isUuid(fileId)) return null;
  const [row] = await db().select().from(files).where(eq(files.id, fileId));
  if (!row) return null;
  if (run.assignment.files?.some((f) => f.id === fileId)) return row;
  if (!row.messageId || row.sessionId !== run.sessionId) return null;
  const [steered] = await db()
    .select({ id: queuedMessages.id })
    .from(queuedMessages)
    .where(
      and(
        eq(queuedMessages.sessionId, run.sessionId),
        eq(queuedMessages.messageId, row.messageId),
        eq(queuedMessages.steerRunId, run.id)
      )
    );
  return steered ? row : null;
}

/**
 * The files a user message attaches, by the ids the upload route returned, in
 * the order given. Each must be an upload to this session that isn't on a
 * message yet. Throws `FileError` (400) otherwise. Run in the transaction
 * that adds the message, with the session locked; `markAttached` follows.
 */
export async function claimUploads(
  tx: Tx,
  sessionId: string,
  ids: unknown
): Promise<FileAttachment[]> {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || !ids.every(isUuid)) {
    throw new FileError("`attachments` must be a list of file ids.", 400);
  }
  if (ids.length > MAX_FILES_PER_MESSAGE) {
    throw new FileError(`At most ${MAX_FILES_PER_MESSAGE} files can be sent with a message.`, 400);
  }
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const rows = await tx
    .select()
    .from(files)
    .where(
      and(
        inArray(files.id, unique),
        eq(files.sessionId, sessionId),
        isNull(files.messageId),
        isNull(files.runId)
      )
    );
  if (rows.length !== unique.length) {
    throw new FileError(
      "An attached file is unknown, expired or already sent. Attach it again.",
      400
    );
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  return unique.map((id) => toAttachment(byId.get(id)!));
}

/** Record the message files were first attached to. Files already on a message keep theirs. */
export async function markAttached(tx: Tx, fileIds: string[], messageId: string) {
  if (!fileIds.length) return;
  await tx
    .update(files)
    .set({ messageId })
    .where(and(inArray(files.id, fileIds), isNull(files.messageId)));
}

/**
 * A file a run uploaded, for its `file-attached` event: null unless the run
 * sent it.
 */
export async function runFile(tx: Tx, runId: string, fileId: string): Promise<FileRow | null> {
  const [row] = await tx
    .select()
    .from(files)
    .where(and(eq(files.id, fileId), eq(files.runId, runId)));
  return row ?? null;
}

/**
 * The files a run downloads into its sandbox: the attachments of the
 * conversation so far, by first appearance and without repeats, the newest
 * `MAX_FILES_RESTORED`. Paths are `attachments/<name>`; a repeated name gets a
 * number, "report (2).pdf".
 */
export function assignFiles(history: ChatMessage[]): AssignedFile[] {
  const seen = new Map<string, FileAttachment>();
  for (const message of history) {
    for (const file of message.attachments ?? []) {
      if (!seen.has(file.id)) seen.set(file.id, file);
    }
  }
  const used = new Set<string>();
  return [...seen.values()].slice(-MAX_FILES_RESTORED).map((file) => {
    const name = uniqueName(file.name, used);
    used.add(name.toLowerCase());
    return { ...file, path: `${ATTACHMENTS_DIR}/${name}` };
  });
}

/** `name`, or "name (2).ext", "name (3).ext"… when taken (case-insensitively). */
function uniqueName(name: string, used: Set<string>): string {
  if (!used.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 2; ; n++) {
    const candidate = `${stem} (${n})${extension}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** The number of distinct files attached in `history`, restored or not. */
export function countHistoryFiles(history: ChatMessage[]): number {
  return new Set(history.flatMap((m) => (m.attachments ?? []).map((f) => f.id))).size;
}

/**
 * Storage keys of a session's files and run transcripts, and its subagent
 * sessions'. Read before the session is deleted: storage doesn't cascade like
 * rows do.
 */
export async function sessionStorageKeys(tx: Tx, sessionId: string): Promise<string[]> {
  const children = tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.parentSessionId, sessionId));
  const rows = await tx
    .select({ key: files.storageKey })
    .from(files)
    .where(or(eq(files.sessionId, sessionId), inArray(files.sessionId, children)));
  const transcripts = await tx
    .select({ key: runTranscripts.storageKey })
    .from(runTranscripts)
    .where(or(eq(runTranscripts.sessionId, sessionId), inArray(runTranscripts.sessionId, children)));
  return [...rows, ...transcripts].map((row) => row.key);
}

/** Delete objects from storage after their rows are gone. Failures are logged, not thrown. */
export async function deleteStoredFiles(keys: string[]): Promise<void> {
  if (!keys.length) return;
  try {
    const storage = await fileStorage();
    await storage.delete(keys);
  } catch (err) {
    console.error(`[files] Deleting ${keys.length} file(s) from storage failed:`, err);
  }
}

/** Rows deleted per sweep. */
const SWEEP_LIMIT = 500;
/** How often a backend instance sweeps. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Delete uploads that were never attached to a message, once they are older
 * than `UNATTACHED_TTL_MS`: rows first (so a file can't be attached after its
 * content is gone), then their content. Runs at most once an hour per
 * instance; safe to run in several at once.
 */
export async function sweepUnattachedFiles(now = Date.now()): Promise<number> {
  const g = globalThis as unknown as { __apexFilesSweptAt?: number };
  if (g.__apexFilesSweptAt && now - g.__apexFilesSweptAt < SWEEP_INTERVAL_MS) return 0;
  g.__apexFilesSweptAt = now;
  const cutoff = new Date(now - UNATTACHED_TTL_MS);
  const stale = db()
    .select({ id: files.id })
    .from(files)
    .where(and(isNull(files.messageId), lt(files.createdAt, cutoff)))
    .orderBy(asc(files.createdAt))
    .limit(SWEEP_LIMIT);
  const deleted = await db()
    .delete(files)
    .where(and(inArray(files.id, stale), isNull(files.messageId)))
    .returning({ key: files.storageKey });
  await deleteStoredFiles(deleted.map((row) => row.key));
  if (deleted.length) console.log(`[files] Deleted ${deleted.length} unattached upload(s).`);
  return deleted.length;
}
