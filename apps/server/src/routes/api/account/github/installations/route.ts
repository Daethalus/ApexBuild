import { requestCookie } from "../../../../../http/context.ts";

import type { GitHubConnectChoices } from "@apex/protocol/git";
import { requireUser, withApi } from "../../../../../server/auth-guard.ts";
import { connectCredential, listGitCredentials } from "../../../../../server/git-store.ts";
import { GitStoreError } from "../../../../../server/git-store-error.ts";
import {
  connectChoices,
  connectInstallation,
  getGitHubApp,
  GITHUB_INSTALLATIONS_COOKIE,
  openInstallationIds,
  toGitHubAppSummary,
} from "../../../../../server/github-app-store.ts";

function errorResponse(error: unknown) {
  if (error instanceof GitStoreError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}

/**
 * The installations the signed-in user may connect: the ones GitHub said
 * they can access when they last authorized. `installations` is null when
 * they need to connect GitHub again.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  try {
    const app = await getGitHubApp();
    if (!app) throw new GitStoreError("A server admin needs to create the GitHub App first.", 409);
    const ids = openInstallationIds(user.id, requestCookie(request, GITHUB_INSTALLATIONS_COOKIE));
    const body: GitHubConnectChoices = {
      installations: ids ? await connectChoices(user.id, ids) : null,
      installUrl: toGitHubAppSummary(app).installUrl,
    };
    return Response.json(body);
  } catch (error) {
    return errorResponse(error);
  }
});

/**
 * Connect one of those installations to the user's own git access. Returns
 * the new credential, and how many repositories of their workspaces it
 * became their access to.
 */
export const POST = withApi(async (request: Request) => {
  const user = await requireUser();
  let body: { installationId?: unknown };
  try {
    body = (await request.json()) as { installationId?: unknown };
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const ids = openInstallationIds(user.id, requestCookie(request, GITHUB_INSTALLATIONS_COOKIE));
    if (!ids) throw new GitStoreError("Connecting GitHub expired. Connect GitHub again.", 403);
    const credentialId = await connectInstallation(user.id, ids, body?.installationId);
    const connected = await connectCredential(user.id, credentialId);
    const credential = (await listGitCredentials(user.id)).find((c) => c.id === credentialId);
    return Response.json({ credential, connected }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});
