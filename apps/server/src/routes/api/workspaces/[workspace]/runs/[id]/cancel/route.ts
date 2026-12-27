import { cancelRun } from "../../../../../../../server/runs.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Ask a run to stop. Idempotent; returns the run's current state (202). The
 * final `cancelled` status arrives on the session's event stream once the
 * worker acknowledges, or after a short grace period if it doesn't.
 */
export const POST = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/runs/[id]/cancel">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  const run = await cancelRun(id, workspaceId, user.id);
  if (!run) {
    return Response.json({ error: "Run not found" }, { status: 404 });
  }
  return Response.json({ run }, { status: 202 });
});
