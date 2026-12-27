import { requireWorkspaceAdmin, withApi } from "../../../../../../server/auth-guard.ts";
import {
  removeWorkspaceMember,
  updateWorkspaceMemberRole,
  WorkspaceError,
} from "../../../../../../server/workspaces-store.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/** Change a member's role. Admins only; the last admin can't be demoted. */
export const PATCH = withApi(async (
  request: Request,
  ctx: RouteContext<"/api/workspaces/[workspace]/members/[userId]">
) => {
  const { workspace, userId } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    return Response.json({ member: await updateWorkspaceMemberRole(workspaceId, userId, body) });
  } catch (error) {
    if (error instanceof WorkspaceError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});

/** Remove a member. Admins only; the last admin can't be removed. */
export const DELETE = withApi(async (
  _request: Request,
  ctx: RouteContext<"/api/workspaces/[workspace]/members/[userId]">
) => {
  const { workspace, userId } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  try {
    return (await removeWorkspaceMember(workspaceId, userId))
      ? new Response(null, { status: 204 })
      : Response.json({ error: "Member not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof WorkspaceError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
