import { requireWorkspace, requireWorkspaceAdmin, withApi } from "../../../../../../server/auth-guard.ts";
import { deleteWorkflow, getWorkflow, updateWorkflow, WorkflowError } from "../../../../../../server/workflow-store.ts";
import { isWorkspaceAdmin } from "../../../../../../lib/workspaces/types.ts";
import type { WorkflowResponse } from "@apex/protocol/workflows";
import type { RouteContext } from "../../../../../../http/route.ts";

const notFound = () => Response.json({ error: "Workflow not found" }, { status: 404 });

/** One workflow with its graph. */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);
  const workflow = await getWorkflow(id, workspaceId);
  return workflow ? Response.json({ workflow } satisfies WorkflowResponse) : notFound();
});

/**
 * Change a workflow. Workspace admins can change any field; `executorId`
 * takes it over (only your own id is accepted). A member the workflow was
 * handed to (`handoverTo`) can accept it (their own `executorId` with a
 * `graph` naming their agents) or decline it (`handoverTo: null`).
 * Body: `UpdateWorkflowRequest` (only the fields to change).
 */
export const PATCH = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId, role } = await requireWorkspace(workspace);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const workflow = await updateWorkflow(id, body, workspaceId, user.id, isWorkspaceAdmin(role));
    return workflow ? Response.json({ workflow } satisfies WorkflowResponse) : notFound();
  } catch (err) {
    if (err instanceof WorkflowError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
});

/** Delete a workflow with its runs. Admins only. Active runs are cancelled first. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  return (await deleteWorkflow(id, workspaceId)) ? new Response(null, { status: 204 }) : notFound();
});
