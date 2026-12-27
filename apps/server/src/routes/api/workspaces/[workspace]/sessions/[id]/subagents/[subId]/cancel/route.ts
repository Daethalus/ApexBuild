import { cancelSubagent } from "../../../../../../../../../server/subagents.ts";
import { requireWorkspace, withApi } from "../../../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../../../http/route.ts";

/** Ask one of a session's subagents to stop. The batch still wakes the manager. */
export const POST = withApi(async (
  _request: Request,
  ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/subagents/[subId]/cancel">
) => {
  const { workspace, id, subId } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  const title = await cancelSubagent(id, subId, workspaceId, user.id);
  if (!title) {
    return Response.json({ error: "Subagent not found" }, { status: 404 });
  }
  return Response.json({ title }, { status: 202 });
});
