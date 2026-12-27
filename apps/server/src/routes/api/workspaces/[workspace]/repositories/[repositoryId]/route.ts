import {
  deleteRepository,
  GitStoreError,
  updateRepository,
} from "../../../../../../server/git-store.ts";
import { requireWorkspaceAdmin, withApi } from "../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Change a repository's name, description, default branch or branch cleanup.
 * Admins only. `refresh` reads the default branch with the admin's own access.
 */
export const PATCH = withApi(async (
  request: Request,
  ctx: RouteContext<"/api/workspaces/[workspace]/repositories/[repositoryId]">
) => {
  const { workspace, repositoryId } = await ctx.params;
  const { user, workspaceId } = await requireWorkspaceAdmin(workspace);
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const repository = await updateRepository(workspaceId, user.id, repositoryId, input);
    return repository
      ? Response.json({ repository })
      : Response.json({ error: "Repository not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});

/** Delete a repository. Admins only. Branches already pushed to the host stay there. */
export const DELETE = withApi(async (
  _request: Request,
  ctx: RouteContext<"/api/workspaces/[workspace]/repositories/[repositoryId]">
) => {
  const { workspace, repositoryId } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  try {
    return (await deleteRepository(workspaceId, repositoryId))
      ? new Response(null, { status: 204 })
      : Response.json({ error: "Repository not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
