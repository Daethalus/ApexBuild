import { requireWorkspace, requireWorkspaceAdmin, withApi } from "../../../../../server/auth-guard.ts";
import {
  addWorkspaceMember,
  listWorkspaceMembers,
  WorkspaceError,
} from "../../../../../server/workspaces-store.ts";
import type {
  AddWorkspaceMemberResponse,
  WorkspaceMembersResponse,
} from "../../../../../lib/workspaces/types.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/** Everyone who can open the workspace. Any member can see the list. */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/members">) => {
  const { workspace } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);
  const members = await listWorkspaceMembers(workspaceId);
  return Response.json({ members } satisfies WorkspaceMembersResponse);
});

/** Add an existing account to the workspace. Admins only. */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/members">) => {
  const { workspace } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const member = await addWorkspaceMember(workspaceId, body);
    return Response.json({ member } satisfies AddWorkspaceMemberResponse, { status: 201 });
  } catch (error) {
    if (error instanceof WorkspaceError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
