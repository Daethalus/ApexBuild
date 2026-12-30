import { deleteWorkspace } from "../../../../server/workspace-deletion.ts";
import { updateWorkspace, WorkspaceError } from "../../../../server/workspaces-store.ts";
import { requireWorkspaceAdmin, withApi } from "../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../http/route.ts";

/** Change workspace settings. Admins only. The URL names the workspace by slug or id. */
export const PATCH = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]">) => {
  const { workspace } = await ctx.params;
  const { user, workspaceId } = await requireWorkspaceAdmin(workspace);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const updated = await updateWorkspace(user.id, workspaceId, body);
    return updated ? Response.json({ workspace: updated })
      : Response.json({ error: "Workspace not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof WorkspaceError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});

/** Delete the workspace for good, with everything in it. Admins only. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]">) => {
  const { workspaceId } = await requireWorkspaceAdmin((await ctx.params).workspace);
  return (await deleteWorkspace(workspaceId))
    ? new Response(null, { status: 204 })
    : Response.json({ error: "Workspace not found" }, { status: 404 });
});
