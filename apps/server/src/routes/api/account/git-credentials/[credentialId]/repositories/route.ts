import { GitStoreError, listCredentialRepositories } from "../../../../../../server/git-store.ts";
import { requireUser, withApi } from "../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * The repositories one of the user's tokens or connections can see on its
 * host (github.com only), read through the host's API, for the
 * add-repository picker. The token stays on the server.
 */
export const GET = withApi(async (
  request: Request,
  ctx: RouteContext<"/api/account/git-credentials/[credentialId]/repositories">
) => {
  const { credentialId } = await ctx.params;
  const user = await requireUser();
  try {
    const list = await listCredentialRepositories(user.id, credentialId, request.signal);
    return list
      ? Response.json(list)
      : Response.json({ error: "Access token not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof GitStoreError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    // The browser closed the dialog; nobody reads the answer.
    if (request.signal.aborted) return new Response(null, { status: 499 });
    throw error;
  }
});
