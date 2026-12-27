// Runtime transcripts: the SDK session a run saves
// with the Apex session, so the next run continues it instead of starting a
// new one from the text history, with the earlier runs' tool calls and
// results still in context.
//
// A run saves its transcript (`PUT /api/runner/runs/:id/transcript`) while it
// goes and once it is done, gzip in the file storage, one object per run.
// When a run is queued, `chooseResume` picks the newest transcript that
// still fits the conversation, newest first:
//
// - It holds the conversation up to some message and nothing the
//   conversation no longer has: the usual next turn. The messages after it
//   are new to it (`covered`).
// - Its run's reply was removed to try the same prompt again (regenerate):
//   a run that stopped before finishing (failed, cancelled, lost) is
//   continued where it stopped (`retry`), so a retry doesn't redo the work;
//   a finished reply is one the user wants replaced, so the transcript that
//   run continued fits instead, and the new reply starts from the turn before.
//
// Saving a transcript drops the session's others except the one it
// continued, which a regenerate of this run falls back to.
import { and, desc, eq, inArray, notInArray, or, sql } from "drizzle-orm";

import type { AssignedResume } from "@apex/protocol/runner";
import { MAX_TRANSCRIPT_BYTES } from "@apex/protocol/runner";
import type { RunStatus } from "@apex/protocol/sessions";

import { db, type Tx } from "./db/index.ts";
import { messages, type RunRow, runs, runTranscripts, sessions } from "./db/schema.ts";
import { PRESIGNED_URL_SECONDS } from "./files/config.ts";
import { fileStorage, storageKey } from "./files/storage.ts";
import { deleteStoredFiles, FileError, receive, type UploadRequest } from "./files/store.ts";

/** A saved transcript, as `chooseResume` weighs it. */
export type TranscriptCandidate = {
  runId: string;
  runtime: string;
  status: RunStatus;
  error: string | null;
  /** The messages the run was given (its assignment's history), in order. */
  historyIds: string[];
  /** The assistant messages it wrote that are still in the session, in order. */
  replyIds: string[];
};

const startsWith = (ids: string[], prefix: string[]) =>
  prefix.length <= ids.length && prefix.every((id, i) => ids[i] === id);

/**
 * Where `candidate`'s transcript continues the conversation `historyIds`
 * (ending with the new run's prompt), or null when it doesn't fit.
 */
export function resumePoint(
  candidate: TranscriptCandidate,
  historyIds: string[]
): Pick<AssignedResume, "covered" | "retry"> | null {
  const covered = [...candidate.historyIds, ...candidate.replyIds];
  // At least the prompt is new.
  if (covered.length < historyIds.length && startsWith(historyIds, covered)) {
    return { covered: covered.length };
  }
  // Its reply was removed to answer the same prompt again.
  if (
    candidate.status !== "completed" &&
    candidate.historyIds.length === historyIds.length &&
    startsWith(historyIds, candidate.historyIds)
  ) {
    const error = candidate.status === "cancelled" ? "it was stopped" : candidate.error;
    return { covered: historyIds.length, retry: error ? { error } : {} };
  }
  return null;
}

/** The newest of `candidates` (newest first) that fits `historyIds`. */
export function chooseResume(
  candidates: TranscriptCandidate[],
  historyIds: string[]
): AssignedResume | undefined {
  for (const candidate of candidates) {
    const point = resumePoint(candidate, historyIds);
    if (point) return { runId: candidate.runId, runtime: candidate.runtime, ...point };
  }
  return undefined;
}

/**
 * The transcript a run queued on `sessionId` with `historyIds` continues,
 * among those a runtime of its chain (`runtimeIds`) wrote: no other can
 * read them. An older one that fits beats none; the turns after it go as text.
 */
export async function resumeForRun(
  tx: Tx,
  sessionId: string,
  historyIds: string[],
  runtimeIds: string[]
): Promise<AssignedResume | undefined> {
  if (!runtimeIds.length) return undefined;
  const rows = await tx
    .select({
      runId: runTranscripts.runId,
      runtime: runTranscripts.runtime,
      status: runs.status,
      error: runs.error,
      historyIds: sql<string[]>`coalesce(jsonb_path_query_array(${runs.assignment} -> 'history', '$[*].id'), '[]'::jsonb)`,
    })
    .from(runTranscripts)
    .innerJoin(runs, eq(runs.id, runTranscripts.runId))
    .where(and(eq(runTranscripts.sessionId, sessionId), inArray(runTranscripts.runtime, runtimeIds)))
    .orderBy(desc(runs.createdAt));
  if (!rows.length) return undefined;
  const replies = await tx
    .select({ id: messages.id, runId: messages.runId })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, "assistant"),
        inArray(
          messages.runId,
          rows.map((row) => row.runId)
        )
      )
    )
    .orderBy(messages.position);
  return chooseResume(
    rows.map((row) => ({
      ...row,
      replyIds: replies.filter((reply) => reply.runId === row.runId).map((reply) => reply.id),
    })),
    historyIds
  );
}

const RUNTIME_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * `PUT /api/runner/runs/:id/transcript`: store the run's transcript,
 * replacing what it saved before, and drop the session's other transcripts
 * except the one this run continued. Throws `FileError` on bad input.
 */
export async function saveRunTranscript(
  run: RunRow,
  runtime: string | null,
  upload: UploadRequest
): Promise<void> {
  if (!runtime || !RUNTIME_ID.test(runtime)) throw new FileError("`runtime` is invalid.", 400);
  const [session] = await db()
    .select({ workspaceId: sessions.workspaceId, parentId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  if (!session) throw new FileError("Run not found", 404);
  const storage = await fileStorage();
  const received = await receive(upload, MAX_TRANSCRIPT_BYTES);
  // An account-level session with no workspace anchor keeps its transcript
  // under "account"; the session id still names it uniquely.
  const key = storageKey(session.workspaceId ?? "account", run.sessionId, `transcript-${run.id}`);
  let dropped: string[] = [];
  try {
    await storage.put(key, received.file, { size: received.size, contentType: "application/gzip" });
    const values = {
      runId: run.id,
      sessionId: run.sessionId,
      workspaceId: session.workspaceId,
      runtime,
      storageKey: key,
      size: received.size,
    };
    try {
      dropped = await db().transaction(async (tx) => {
        // removeSession locks the manager before collecting storage keys.
        // The insert's FK locks only the child: without also taking the
        // manager lock a first checkpoint can land after that collection
        // and cascade away, leaving its object behind.
        if (session.parentId) {
          // The child before its parent, like every writer (see the lock order
          // in `runs.ts`). Left to the insert, the child came second and
          // deadlocked with the subagent's own events.
          await tx
            .select({ id: sessions.id })
            .from(sessions)
            .where(eq(sessions.id, run.sessionId));
          const [parent] = await tx
            .select({ id: sessions.id })
            .from(sessions)
            .where(eq(sessions.id, session.parentId));
          if (!parent) throw new FileError("Session deleted", 404);
        }
        await tx
          .insert(runTranscripts)
          .values(values)
          .onConflictDoUpdate({
            target: runTranscripts.runId,
            set: { runtime, size: received.size, updatedAt: sql`now()` },
          });
        const keep = [run.id, ...(run.assignment.resume ? [run.assignment.resume.runId] : [])];
        const rows = await tx
          .delete(runTranscripts)
          .where(and(eq(runTranscripts.sessionId, run.sessionId), notInArray(runTranscripts.runId, keep)))
          .returning({ key: runTranscripts.storageKey });
        return rows.map((row) => row.key);
      });
    } catch (err) {
      // The session (or the run) was deleted meanwhile.
      await storage.delete([key]).catch(() => {});
      throw err;
    }
  } finally {
    await received.cleanup();
  }
  await deleteStoredFiles(dropped);
}

/**
 * `GET /api/runner/runs/:id/transcript`: the transcript the run's assignment
 * continues, streamed or redirected to a presigned URL. 404 when it has none.
 */
export async function serveRunTranscript(run: RunRow): Promise<Response> {
  const resume = run.assignment.resume;
  const [row] = resume
    ? await db()
        .select()
        .from(runTranscripts)
        .where(and(eq(runTranscripts.runId, resume.runId), eq(runTranscripts.sessionId, run.sessionId)))
    : [];
  if (!row) return Response.json({ error: "The run continues no transcript." }, { status: 404 });
  const storage = await fileStorage();
  const url = await storage.presign(row.storageKey, {
    contentType: "application/gzip",
    disposition: "attachment",
    expiresIn: PRESIGNED_URL_SECONDS,
  });
  if (url) return new Response(null, { status: 302, headers: { Location: url } });
  const content = await storage.get(row.storageKey);
  if (!content) return Response.json({ error: "The transcript's content is missing." }, { status: 404 });
  return new Response(content.body, {
    headers: { "Content-Type": "application/gzip", "Content-Length": String(content.size) },
  });
}

/**
 * Storage keys of the transcripts in these sessions or workspaces. Read
 * before they are deleted: storage doesn't cascade like rows do.
 */
export async function transcriptStorageKeys(
  tx: Tx,
  scope: { sessionIds?: string[]; workspaceIds?: string[] }
): Promise<string[]> {
  const sessionIds = scope.sessionIds ?? [];
  const workspaceIds = scope.workspaceIds ?? [];
  if (!sessionIds.length && !workspaceIds.length) return [];
  // Account deletion: serialize with first saves (FK key-share locks)
  // before taking the snapshot of objects to remove.
  await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(or(inArray(sessions.id, sessionIds), inArray(sessions.workspaceId, workspaceIds)))
    .orderBy(sessions.id);
  const rows = await tx
    .select({ key: runTranscripts.storageKey })
    .from(runTranscripts)
    .where(
      or(
        ...(sessionIds.length ? [inArray(runTranscripts.sessionId, sessionIds)] : []),
        ...(workspaceIds.length ? [inArray(runTranscripts.workspaceId, workspaceIds)] : [])
      )
    );
  return rows.map((row) => row.key);
}
