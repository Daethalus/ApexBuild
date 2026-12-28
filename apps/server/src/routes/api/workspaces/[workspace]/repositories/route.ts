import {
  createRepository,
  GitStoreError,
  listRepositories,
} from "../../../../../server/git-store.ts";
import { requireWorkspace, requireWorkspaceAdmin, withApi } from "../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * The workspace's repositories, without any token, each with the caller's
 * own access to it. Members only.
 */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/repositories">) => {
  const { workspace } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  try {
    return Response.json({ repositories: await listRepositories(workspaceId, user.id) });
  } catch (error) {
    if (error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});

/**
 * Add a repository. Admins only. It is checked over HTTP first
 * (`verifyRepository`) with the admin's own credential, which becomes their
 * access to it; other members whose credentials can read it get theirs.
 */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/repositories">) => {
  const { workspace } = await ctx.params;
  const { user, workspaceId } = await requireWorkspaceAdmin(workspace);
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    return Response.json({ repository: await createRepository(workspaceId, user.id, input) }, { status: 201 });
  } catch (error) {
    if (error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
