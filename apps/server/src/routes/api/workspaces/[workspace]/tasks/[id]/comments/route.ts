import { addComment, TaskError } from "../../../../../../../server/tasks-store.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/** Comment on a task. Body: `CreateTaskCommentRequest`; returns `{ comment }`. */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks/[id]/comments">) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    const comment = await addComment(id, body, workspaceId);
    if (!comment) {
      return Response.json({ error: "Task not found" }, { status: 404 });
    }
    return Response.json({ comment }, { status: 201 });
  } catch (err) {
    if (err instanceof TaskError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
});
