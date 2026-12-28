import { ApiError, withSession } from "../../../../../server/auth-guard.ts";
import { stopSession } from "../../../../../server/subagents.ts";

/**
 * "Stop all": cancel the session's active run and every active subagent, and
 * suppress any results that had not been delivered. No wake-up follows.
 */
export const POST = withSession(async ({ id, user, workspaceId }) => {
  if (!(await stopSession(id, workspaceId, user.id))) throw new ApiError("Session not found", 404);
  return Response.json({ stopped: true }, { status: 202 });
});
