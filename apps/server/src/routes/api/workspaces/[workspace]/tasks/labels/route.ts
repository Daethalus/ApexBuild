import { createTaskLabel, listTaskLabels, TaskError } from "../../../../../../server/tasks-store.ts";
import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import type { TaskLabel, TaskLabelsResponse } from "@apex/protocol/tasks";
import type { RouteContext } from "../../../../../../http/route.ts";

/** The workspace's task labels, by name: `TaskLabelsResponse`. */
export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks/labels">) => {
    const { workspace } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    const body: TaskLabelsResponse = { labels: await listTaskLabels(workspaceId) };
    return Response.json(body);
  });

/**
 * Create a label. Body: `CreateTaskLabelRequest`; returns `{ label }` (201),
 * or 409 when the workspace already has a label of that name (ignoring case)
 * or as many labels as it can have.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/tasks/labels">) => {
    const { workspace } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    try {
      const label: TaskLabel = await createTaskLabel(workspaceId, body);
      return Response.json({ label }, { status: 201 });
    } catch (err) {
      if (err instanceof TaskError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  });
