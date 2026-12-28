import { ApiError, requireRunSession, withApi } from "../../../../../server/auth-guard.ts";
import { cancelRun } from "../../../../../server/runs.ts";

/**
 * Ask a run to stop. Idempotent; returns the run's current state (202). The
 * final `cancelled` status arrives on the session's event stream once the
 * worker acknowledges, or after a short grace period if it doesn't.
 */
export const POST = withApi(async (_request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const { user, workspaceId } = await requireRunSession(id);
  const run = await cancelRun(id, workspaceId, user.id);
  if (!run) throw new ApiError("Run not found", 404);
  return Response.json({ run }, { status: 202 });
});
