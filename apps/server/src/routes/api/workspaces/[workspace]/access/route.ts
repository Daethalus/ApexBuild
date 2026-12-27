import type { RouteContext } from "../../../../../http/route.ts";
import { requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";

/** The workspace a URL names (slug or id) and the user's role in it. 404 when unknown or not a member. */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/access">) => {
  const { workspace } = await ctx.params;
  const { workspaceId, role } = await requireWorkspace(workspace);
  return Response.json({ workspaceId, role });
});
