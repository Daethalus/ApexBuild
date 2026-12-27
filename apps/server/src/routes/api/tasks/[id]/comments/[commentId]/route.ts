import { deleteComment } from "../../../../../../server/tasks-store.ts";
import { withTask } from "../../../../../../server/auth-guard.ts";

/** Delete a comment from a task's activity. */
export const DELETE = withTask(async ({ id, workspaceId }, _request, { commentId }) => {
  if (!(await deleteComment(id, commentId, workspaceId))) {
    return Response.json({ error: "Comment not found" }, { status: 404 });
  }
  return new Response(null, { status: 204 });
});
