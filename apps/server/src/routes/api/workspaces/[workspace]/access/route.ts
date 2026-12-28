import type { RouteContext } from "../../../../../http/route.ts";
import { ApiError, requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";

/**
 * The workspace a URL names (slug or id) and the user's role in it. It decides
 * whether a page exists for them, so not being a member is a 404 like an
 * unknown workspace, not the other routes' 403.
 */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/access">) => {
  const { workspace } = await ctx.params;
  try {
    const { workspaceId, role } = await requireWorkspace(workspace);
    return Response.json({ workspaceId, role });
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) throw new ApiError("Workspace not found", 404);
    throw error;
  }
});
