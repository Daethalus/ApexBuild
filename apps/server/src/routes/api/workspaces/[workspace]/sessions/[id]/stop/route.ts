import { stopSession } from "../../../../../../../server/subagents.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * "Stop all": cancel the session's active run and every active subagent, and
 * suppress any results that had not been delivered. No wake-up follows.
 */
export const POST = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/stop">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  if (!(await stopSession(id, workspaceId, user.id))) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }
  return Response.json({ stopped: true }, { status: 202 });
});
