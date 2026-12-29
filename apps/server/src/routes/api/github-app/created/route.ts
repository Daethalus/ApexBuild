import { requestCookie } from "../../../../http/context.ts";
import { ApiResponse } from "../../../../http/response.ts";

import { requireServerAdmin } from "../../../../server/auth-guard.ts";
import { clearCookie } from "../../../../server/auth-cookies.ts";
import { GitStoreError } from "../../../../server/git-store-error.ts";
import {
  completeGitHubApp,
  cookieMatches,
  GITHUB_APP_PATH,
  GITHUB_APP_STATE_COOKIE,
  GITHUB_RETURN_COOKIE,
  gitHubReturnPath,
} from "../../../../server/github-app-store.ts";
import { appOrigin } from "../../../../server/oauth.ts";

/**
 * GitHub's `redirect_url`: the server's app exists on GitHub. Exchange its
 * code for the app's key and store it. The code is only accepted with the
 * state cookie of the server admin who started: otherwise a link could make
 * someone else's app, whose key they hold, the server's.
 *
 * The app is the server's, not a workspace's, so the answer lands on
 * `/settings/github-app`, or on the welcome setup when it was started there; a
 * visitor who isn't a server admin is sent on to their account settings from
 * the former.
 */
export async function GET(request: Request) {
  const origin = appOrigin(request);
  const url = new URL(request.url);

  const finish = (params: Record<string, string>) => {
    const destination = new URL(gitHubReturnPath(requestCookie(request, GITHUB_RETURN_COOKIE), GITHUB_APP_PATH), origin);
    for (const [key, value] of Object.entries(params)) destination.searchParams.set(key, value);
    const response = ApiResponse.redirect(destination);
    clearCookie(response, GITHUB_APP_STATE_COOKIE);
    clearCookie(response, GITHUB_RETURN_COOKIE);
    return response;
  };

  let userId: string;
  try {
    userId = (await requireServerAdmin()).id;
  } catch (error) {
    return finish({ githubError: error instanceof Error ? error.message : "Only server admins can do that" });
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookie = requestCookie(request, GITHUB_APP_STATE_COOKIE);
  const isPublic = state ? cookieMatches(cookie, `${state}.public`) : false;
  const isPrivate = state ? cookieMatches(cookie, `${state}.private`) : false;
  if (!code || !(isPublic || isPrivate)) {
    return finish({ githubError: "Creating the GitHub App expired or was started in another browser. Try again." });
  }

  try {
    await completeGitHubApp(userId, code, isPublic);
    return finish({ githubApp: "created" });
  } catch (error) {
    if (error instanceof GitStoreError) return finish({ githubError: error.message });
    throw error;
  }
}
