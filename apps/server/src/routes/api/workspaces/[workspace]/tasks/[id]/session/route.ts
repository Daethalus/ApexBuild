import { startTaskSession, TaskSessionError } from "../../../../../../../server/task-sessions.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { StartTaskSessionRequest, StartTaskSessionResponse } from "@apex/protocol/tasks";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Start one of your managers on the task: the task's
 * session is created if it has none, and a run whose prompt is the task's
 * brief is queued there, with your model secrets. Only the task's assignee
 * may (an unassigned task is assigned to you first); the task moves to in
 * progress. Body: `StartTaskSessionRequest`; 202 with
 * `StartTaskSessionResponse`, 403 when the task is someone else's, or 409
 * while the session has a run in progress.
 */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks/[id]/session">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);

  let body: StartTaskSessionRequest = {};
  const text = await request.text();
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    const start = await startTaskSession({
      taskId: id,
      workspaceId,
      userId: user.id,
      ...(body.agentId !== undefined && { agentId: body.agentId }),
      ...(body.message !== undefined && { note: body.message }),
    });
    if (start.status === "busy") {
      return Response.json({ error: start.message, session: start.session }, { status: 409 });
    }
    const { status: _status, ...response } = start;
    return Response.json(response satisfies StartTaskSessionResponse, { status: 202 });
  } catch (err) {
    if (err instanceof TaskSessionError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
});
