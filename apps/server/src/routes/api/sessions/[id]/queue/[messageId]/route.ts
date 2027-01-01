import type { SendQueuedResponse } from "@apex/protocol/sessions";

import { ApiError, refuseDirector, withSession } from "../../../../../../server/auth-guard.ts";
import { RunError, steerQueuedMessage, withdrawQueuedTurn } from "../../../../../../server/runs.ts";

/**
 * Give a queued message to the agent that is replying now, instead of after
 * its reply. It stays in the queue, `steering`, until the agent reads it. When no reply
 * is in progress any more, it starts its own as it would have. 404 for a
 * message that isn't queued.
 */
export const POST = withSession(async (session, _request, { messageId }) => {
  refuseDirector(session, "A director session has no queue.");
  const { id, user, workspaceId } = session;
  const queued = workspaceId ? await steerQueuedMessage(id, messageId, workspaceId, user.id) : null;
  if (!queued) throw new ApiError("No such queued message", 404);
  return Response.json({ queued } satisfies SendQueuedResponse, { status: 202 });
});

/**
 * Take a message back out of the session's queue before its turn starts: it leaves the queue and its files are deleted.
 * A message whose turn already started isn't in the queue any more, so it
 * answers 404. One that is on its way to the agent (`steering`) answers 409.
 */
export const DELETE = withSession(async (session, _request, { messageId }) => {
  refuseDirector(session, "A director session has no queue.");
  const { id, user, workspaceId } = session;
  try {
    if (!workspaceId || !(await withdrawQueuedTurn(id, messageId, workspaceId, user.id))) {
      throw new ApiError("No such queued message", 404);
    }
  } catch (err) {
    if (err instanceof RunError) throw new ApiError(err.message, err.status);
    throw err;
  }
  return new Response(null, { status: 204 });
});
