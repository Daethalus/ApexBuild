import { requireWorkspaceAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { searchWorkspaceUsers } from "../../../../../server/workspaces-store.ts";
import type { WorkspaceUsersResponse } from "../../../../../lib/workspaces/types.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * Search the server's accounts for people who can be added to the workspace.
 * Admins only; accounts that are already members are left out.
 */
export const GET = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/users">) => {
  const { workspace } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  const query = new URL(request.url).searchParams.get("query") ?? "";
  const users = await searchWorkspaceUsers(workspaceId, query);
  return Response.json({ users } satisfies WorkspaceUsersResponse);
});
