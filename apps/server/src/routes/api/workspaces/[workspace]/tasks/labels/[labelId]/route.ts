import { deleteTaskLabel, TaskError, updateTaskLabel } from "../../../../../../../server/tasks-store.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { DeleteTaskLabelResponse } from "@apex/protocol/tasks";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Rename, recolor or describe a label. Body: `UpdateTaskLabelRequest`;
 * returns `{ label }`, or 409 when another label has the new name.
 */
export const PATCH = withApi(
  async (
    request: Request,
    ctx: RouteContext<"/api/workspaces/[workspace]/tasks/labels/[labelId]">
  ) => {
    const { workspace, labelId } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    try {
      const label = await updateTaskLabel(labelId, body, workspaceId);
      if (!label) return Response.json({ error: "Label not found" }, { status: 404 });
      return Response.json({ label });
    } catch (err) {
      if (err instanceof TaskError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  });

/**
 * Delete a label. It is taken off every task that has it, archived ones too;
 * returns `DeleteTaskLabelResponse`, how many tasks had it.
 */
export const DELETE = withApi(
  async (
    _request: Request,
    ctx: RouteContext<"/api/workspaces/[workspace]/tasks/labels/[labelId]">
  ) => {
    const { workspace, labelId } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    const tasks = await deleteTaskLabel(labelId, workspaceId);
    if (tasks === null) return Response.json({ error: "Label not found" }, { status: 404 });
    const body: DeleteTaskLabelResponse = { tasks };
    return Response.json(body);
  });
