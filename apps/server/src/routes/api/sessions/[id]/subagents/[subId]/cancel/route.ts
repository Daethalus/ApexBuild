import { ApiError, refuseDirector, withSession } from "../../../../../../../server/auth-guard.ts";
import { cancelSubagent } from "../../../../../../../server/subagents.ts";

/** Ask one of a session's subagents to stop. The batch still wakes the manager. */
export const POST = withSession(async (session, _request, { subId }) => {
  refuseDirector(session, "A director session has no subagents.");
  const { id, user, workspaceId } = session;
  const title = workspaceId && (await cancelSubagent(id, subId, workspaceId, user.id));
  if (!title) throw new ApiError("Subagent not found", 404);
  return Response.json({ title }, { status: 202 });
});
