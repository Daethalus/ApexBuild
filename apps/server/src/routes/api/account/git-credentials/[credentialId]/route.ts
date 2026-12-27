import {
  deleteGitCredential,
  GitStoreError,
  updateGitCredential,
} from "../../../../../server/git-store.ts";
import { requireUser, withApi } from "../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * Change one of the user's own tokens (name, user name, token) or GitHub
 * connections (name, workflow setting, `refresh`). Another user's is 404.
 */
export const PATCH = withApi(async (
  request: Request,
  ctx: RouteContext<"/api/account/git-credentials/[credentialId]">
) => {
  const { credentialId } = await ctx.params;
  const user = await requireUser();
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const credential = await updateGitCredential(user.id, credentialId, input);
    return credential
      ? Response.json({ credential })
      : Response.json({ error: "Access token not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});

/** Delete one of the user's tokens or connections, and their access through it. */
export const DELETE = withApi(async (
  _request: Request,
  ctx: RouteContext<"/api/account/git-credentials/[credentialId]">
) => {
  const { credentialId } = await ctx.params;
  const user = await requireUser();
  try {
    return (await deleteGitCredential(user.id, credentialId))
      ? new Response(null, { status: 204 })
      : Response.json({ error: "Access token not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
