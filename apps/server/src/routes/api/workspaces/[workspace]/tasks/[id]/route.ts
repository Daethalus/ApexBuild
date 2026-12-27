import { deleteTask, getTask, TaskError, updateTask } from "../../../../../../server/tasks-store.ts";
import { startOnAssignment, taskSessionOf } from "../../../../../../server/task-sessions.ts";
import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import type { TaskDetailResponse, UpdateTaskResponse } from "@apex/protocol/tasks";
import type { RouteContext } from "../../../../../../http/route.ts";

/** A task, its activity log and its session: `TaskDetailResponse`. */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);
  const detail = await getTask(id, workspaceId);
  if (!detail) {
    return Response.json({ error: "Task not found" }, { status: 404 });
  }
  const body: TaskDetailResponse = { ...detail, session: await taskSessionOf(id, workspaceId) };
  return Response.json(body);
});

/**
 * Update a task. Body: `UpdateTaskRequest`; returns `UpdateTaskResponse`.
 * The assignee is a member. With `startSession: true`, assigning the task to
 * yourself starts your default manager on it in the task's session; `start` says how that went. The change is saved
 * either way.
 */
export const PATCH = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    const result = await updateTask(id, body, workspaceId);
    if (!result) {
      return Response.json({ error: "Task not found" }, { status: 404 });
    }
    const start = await startOnAssignment({
      task: result.task,
      body,
      assigned: result.activity.some((entry) => entry.kind === "assignee" && entry.to !== null),
      workspaceId,
      userId: user.id,
    });
    const response: UpdateTaskResponse =
      start?.status === "started"
        ? { task: start.task, activity: [...result.activity, ...start.activity], start }
        : { ...result, ...(start && { start }) };
    return Response.json(response);
  } catch (err) {
    if (err instanceof TaskError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
});

/** Delete a task and its activity. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);
  if (!(await deleteTask(id, workspaceId))) {
    return Response.json({ error: "Task not found" }, { status: 404 });
  }
  return new Response(null, { status: 204 });
});
