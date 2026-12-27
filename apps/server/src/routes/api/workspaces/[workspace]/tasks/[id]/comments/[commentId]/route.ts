import { deleteComment } from "../../../../../../../../server/tasks-store.ts";
import { requireWorkspace, withApi } from "../../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../../http/route.ts";

/** Delete a comment from a task's activity. */
export const DELETE = withApi(async (
  _request: Request,
  ctx: RouteContext<"/api/workspaces/[workspace]/tasks/[id]/comments/[commentId]">
) => {
  const { workspace, id, commentId } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);
  if (!(await deleteComment(id, commentId, workspaceId))) {
    return Response.json({ error: "Comment not found" }, { status: 404 });
  }
  return new Response(null, { status: 204 });
});
