import { requireWorkspace, requireWorkspaceAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { createWorkflow, listWorkflows, WorkflowError } from "../../../../../server/workflow-store.ts";
import type { WorkflowResponse, WorkflowsResponse } from "@apex/protocol/workflows";
import type { RouteContext } from "../../../../../http/route.ts";

/** List the workspace's workflows, most recently edited first, with the last run. */
export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows">) => {
    const { workspace } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    const body: WorkflowsResponse = { workflows: await listWorkflows(workspaceId) };
    return Response.json(body);
  });

/**
 * Create a workflow. Admins only; the creator is its executor, the member it
 * runs as. Body: `CreateWorkflowRequest`.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspaceAdmin(workspace);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    try {
      const workflow = await createWorkflow(body, workspaceId, user.id);
      return Response.json({ workflow } satisfies WorkflowResponse, { status: 201 });
    } catch (err) {
      if (err instanceof WorkflowError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  });
