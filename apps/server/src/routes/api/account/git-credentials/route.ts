import {
  createGitCredential,
  GitStoreError,
  listGitCredentials,
} from "../../../../server/git-store.ts";
import { usingDevelopmentKey } from "../../../../server/secrets.ts";
import { requireUser, withApi } from "../../../../server/auth-guard.ts";

/**
 * The signed-in user's access tokens and GitHub connections (Settings → Git
 * access, docs/user-git-access.md), without their tokens. A user only ever
 * reads their own.
 */
export const GET = withApi(async () => {
  const user = await requireUser();
  try {
    return Response.json({
      credentials: await listGitCredentials(user.id),
      developmentKey: usingDevelopmentKey(),
    });
  } catch (error) {
    return errorResponse(error);
  }
});

/**
 * Add an access token to the user's own git access. The response never
 * contains the token; `connected` says how many repositories of their
 * workspaces it became their access to.
 */
export const POST = withApi(async (request: Request) => {
  const user = await requireUser();
  try {
    return Response.json(await createGitCredential(user.id, await body(request)), { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});

async function body(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new GitStoreError("Invalid JSON body", 400);
  }
}

function errorResponse(error: unknown) {
  if (error instanceof GitStoreError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}
