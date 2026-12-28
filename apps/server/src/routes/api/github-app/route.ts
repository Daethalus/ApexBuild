import { ApiResponse } from "../../../http/response.ts";

import type { GitHubAppResponse } from "@apex/protocol/git";
import { ApiError, ONLY_AT_THE_COMPUTER, requireServerAdmin, requireUser, withApi } from "../../../server/auth-guard.ts";
import { cookieAttributes } from "../../../server/auth-cookies.ts";
import { GitStoreError } from "../../../server/git-store-error.ts";
import {
  deleteGitHubApp,
  getGitHubApp,
  GITHUB_APP_PATH,
  GITHUB_APP_STATE_COOKIE,
  GITHUB_RETURN_COOKIE,
  GITHUB_STATE_TTL_SECONDS,
  gitHubReturnCookieValue,
  gitHubReturnPath,
  listGitHubAppInstallations,
  startGitHubApp,
  toGitHubAppSummary,
} from "../../../server/github-app-store.ts";
import { appOrigin } from "../../../server/oauth.ts";

function errorResponse(error: unknown) {
  if (error instanceof GitStoreError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  throw error;
}

/**
 * The server's GitHub App, or null. Anyone signed in may ask: workspace admins
 * need to know whether they can connect GitHub. With `?installations=1`,
 * server admins also get its installations.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const row = await getGitHubApp();
  const body: GitHubAppResponse = { app: row ? toGitHubAppSummary(row) : null };
  if (row && user.serverAdmin && new URL(request.url).searchParams.get("installations")) {
    try {
      body.installations = await listGitHubAppInstallations();
    } catch (error) {
      if (!(error instanceof GitStoreError)) throw error;
      body.installationsError = error.message;
    }
  }
  return Response.json(body);
});

/**
 * Start creating the server's app: the manifest form
 * the browser posts to GitHub. The state, and whether the admin asked for a
 * public app, wait in a cookie only `/api/github-app/created` reads. Another
 * says whether that lands on the welcome setup (`returnTo`) or the app's settings.
 * Not on a paired device: GitHub would only ever lead back to the address it uses.
 */
export const POST = withApi(async (request: Request) => {
  if ((await requireServerAdmin()).viaDevice) throw new ApiError(ONLY_AT_THE_COMPUTER, 403);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    const { state, isPublic, form } = await startGitHubApp(body, appOrigin(request));
    const response = ApiResponse.json(form);
    response.setCookie(GITHUB_APP_STATE_COOKIE, `${state}.${isPublic ? "public" : "private"}`, {
      ...cookieAttributes(),
      maxAge: GITHUB_STATE_TTL_SECONDS,
    });
    const returnTo = gitHubReturnPath((body as { returnTo?: unknown }).returnTo, GITHUB_APP_PATH);
    response.setCookie(GITHUB_RETURN_COOKIE, gitHubReturnCookieValue(returnTo), {
      ...cookieAttributes(),
      maxAge: GITHUB_STATE_TTL_SECONDS,
    });
    return response;
  } catch (error) {
    return errorResponse(error);
  }
});

/** Delete the server's app: uninstall it everywhere and remove every workspace's connection. */
export const DELETE = withApi(async () => {
  await requireServerAdmin();
  try {
    return Response.json(await deleteGitHubApp());
  } catch (error) {
    return errorResponse(error);
  }
});
