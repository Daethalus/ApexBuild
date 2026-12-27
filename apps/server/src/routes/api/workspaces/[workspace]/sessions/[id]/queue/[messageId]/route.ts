import { withdrawQueuedTurn } from "../../../../../../../../server/runs.ts";
import { requireWorkspace, withApi } from "../../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../../http/route.ts";

/**
 * Take a message back out of the session's queue before its turn starts: it leaves the queue and its files are deleted.
 * A message whose turn already started isn't in the queue any more, so it
 * answers 404.
 */
export const DELETE = withApi(
  async (
    _request: Request,
    ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/queue/[messageId]">
  ) => {
    const { workspace, id, messageId } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    if (!(await withdrawQueuedTurn(id, messageId, workspaceId, user.id))) {
      return Response.json({ error: "No such queued message" }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  }
);
