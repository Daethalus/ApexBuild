import { requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";
import { listWorkspaceMembers } from "../../../../../server/workspaces-store.ts";
import type { WorkspaceMembersResponse } from "../../../../../lib/workspaces/types.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * Everyone who can open the workspace: the members of its organization. Any
 * member can see the list. People are added, changed and removed there
 * (`/api/organizations/:id/members`), for all its workspaces at once.
 */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/members">) => {
  const { workspace } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);
  const members = await listWorkspaceMembers(workspaceId);
  return Response.json({ members } satisfies WorkspaceMembersResponse);
});
