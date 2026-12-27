import { createTask, listTasks, TaskError } from "../../../../../server/tasks-store.ts";
import { startOnAssignment, taskSessionsFor } from "../../../../../server/task-sessions.ts";
import { requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";
import type { CreateTaskResponse, TasksResponse } from "@apex/protocol/tasks";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * List the workspace's tasks, by number, with the sessions of those a manager
 * works on. `?archived=` picks which tasks: `exclude` (the default, the
 * board), `include` (archived tasks too, for the board's "Show archived") or
 * `only` (the archived tasks alone).
 */
export const GET = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks">) => {
    const { workspace } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    const archived = new URL(request.url).searchParams.get("archived") ?? "exclude";
    if (archived !== "exclude" && archived !== "include" && archived !== "only") {
      return Response.json(
        { error: "`archived` must be `exclude`, `include` or `only`" },
        { status: 400 }
      );
    }
    const [tasks, sessions] = await Promise.all([
      listTasks(workspaceId, { archived }),
      taskSessionsFor(workspaceId),
    ]);
    const body: TasksResponse = { tasks, sessions };
    return Response.json(body);
  });

/**
 * Create a task. Body: `CreateTaskRequest`; the assignee is a member. With
 * `startSession: true`, a task you create assigned to yourself starts your
 * default manager on it; `start` says how that went.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    try {
      const task = await createTask(body, workspaceId);
      const start = await startOnAssignment({
        task,
        body,
        assigned: !!task.assigneeId,
        workspaceId,
        userId: user.id,
      });
      const response: CreateTaskResponse =
        start?.status === "started" ? { task: start.task, start } : { task, ...(start && { start }) };
      return Response.json(response, { status: 201 });
    } catch (err) {
      if (err instanceof TaskError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  });
