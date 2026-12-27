import type { Repository } from "@apex/protocol/git";

import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import { GitStoreError, removeRepositoryAccess, setRepositoryAccess } from "../../../../../../../server/git-store.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

type Context = RouteContext<"/api/workspaces/[workspace]/repositories/[repositoryId]/access">;

function errorResponse(error: unknown) {
  if (error instanceof GitStoreError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}

/**
 * Record the caller's own access to a repository:
 * `{ credentialId }` names one of their tokens or GitHub connections, or,
 * left out, each of theirs for the repository's host is tried. The host is
 * asked first; a credential that can't read it is 422. Any member.
 */
export const PUT = withApi(async (request: Request, ctx: Context) => {
  const { workspace, repositoryId } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  let input: unknown = {};
  const text = await request.text();
  if (text.trim()) {
    try {
      input = JSON.parse(text);
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
  }
  try {
    const repository = await setRepositoryAccess(workspaceId, user.id, repositoryId, input);
    return repository
      ? Response.json({ repository } satisfies { repository: Repository })
      : Response.json({ error: "Repository not found" }, { status: 404 });
  } catch (error) {
    return errorResponse(error);
  }
});

/** Forget the caller's access to a repository; their runs no longer reach it. */
export const DELETE = withApi(async (_request: Request, ctx: Context) => {
  const { workspace, repositoryId } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  try {
    const repository = await removeRepositoryAccess(workspaceId, user.id, repositoryId);
    return repository
      ? Response.json({ repository } satisfies { repository: Repository })
      : Response.json({ error: "Repository not found" }, { status: 404 });
  } catch (error) {
    return errorResponse(error);
  }
});
