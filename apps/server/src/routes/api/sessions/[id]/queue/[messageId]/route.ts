import { ApiError, refuseDirector, withSession } from "../../../../../../server/auth-guard.ts";
import { withdrawQueuedTurn } from "../../../../../../server/runs.ts";

/**
 * Take a message back out of the session's queue before its turn starts: it leaves the queue and its files are deleted.
 * A message whose turn already started isn't in the queue any more, so it
 * answers 404.
 */
export const DELETE = withSession(async (session, _request, { messageId }) => {
  refuseDirector(session, "A director session has no queue.");
  const { id, user, workspaceId } = session;
  if (!workspaceId || !(await withdrawQueuedTurn(id, messageId, workspaceId, user.id))) {
    throw new ApiError("No such queued message", 404);
  }
  return new Response(null, { status: 204 });
});
