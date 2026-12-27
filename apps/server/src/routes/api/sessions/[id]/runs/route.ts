import type { ChatRequest, StartRunResponse } from "@apex/protocol/sessions";

import { ApiError, jsonBody, withSession } from "../../../../../server/auth-guard.ts";
import { DirectorError, startDirectorRun } from "../../../../../server/director-store.ts";
import { RunError, startRun } from "../../../../../server/runs.ts";

/**
 * Send a message (or regenerate the last reply). Records the user's turn,
 * queues the run and returns immediately with 202. A message written while
 * another run is still working doesn't start a run: it waits in the session's
 * queue and starts when that run ends, so the
 * response carries `queued` instead of `run`. A worker claims a run and
 * creates its sandbox. Progress is delivered on `GET /api/sessions/:id/events`,
 * not on this response, so the run keeps going if the browser navigates away
 * or reloads.
 *
 * A director session has no queue and takes no files: a message while a run
 * works is a 409, and one with files a 400.
 */
export const POST = withSession(async ({ id, kind, user, workspaceId }, request) => {
  const body = await jsonBody(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("Invalid JSON body", 400);
  const message = body as ChatRequest;
  try {
    let result: StartRunResponse;
    if (kind === "director") result = { run: await startDirectorRun(id, message, user.id) };
    else if (workspaceId) result = await startRun(id, message, workspaceId, user.id);
    else throw new ApiError("Session not found", 404);
    return Response.json(result, { status: 202 });
  } catch (err) {
    if (err instanceof RunError || err instanceof DirectorError) throw new ApiError(err.message, err.status);
    throw err;
  }
});
