import { requestCookie } from "../../../../http/context.ts";
import { ApiResponse } from "../../../../http/response.ts";

import { clearCookie, cookieAttributes } from "../../../../server/auth-cookies.ts";
import { getAuthUser } from "../../../../server/auth-store.ts";
import { GitStoreError } from "../../../../server/git-store-error.ts";
import {
  connectAuthorized,
  cookieMatches,
  GIT_ACCESS_PATH,
  GITHUB_CONNECT_COOKIE,
  GITHUB_INSTALLATIONS_COOKIE,
  GITHUB_INSTALLATIONS_TTL_SECONDS,
  GITHUB_RETURN_COOKIE,
  gitHubReturnPath,
  sealInstallationIds,
} from "../../../../server/github-app-store.ts";
import { appOrigin } from "../../../../server/oauth.ts";

/**
 * GitHub's OAuth callback: a user authorized the
 * app to connect GitHub to their own git access.
 * Read which installations they can access, keep only the ids (encrypted,
 * for this user), and open the chooser on the page that started the flow
 * (`apex_github_return`: welcome setup or Git access settings). The connect
 * cookie that `/api/account/github/connect` set must name the signed-in user
 * and the state GitHub sends back.
 */
export async function GET(request: Request) {
  const origin = appOrigin(request);
  const url = new URL(request.url);
  const connect = requestCookie(request, GITHUB_CONNECT_COOKIE);
  const user = await getAuthUser();
  const returnTo = gitHubReturnPath(requestCookie(request, GITHUB_RETURN_COOKIE), GIT_ACCESS_PATH);

  const back = (params: Record<string, string>) => {
    const destination = new URL(returnTo, origin);
    for (const [key, value] of Object.entries(params)) destination.searchParams.set(key, value);
    return ApiResponse.redirect(destination);
  };
  const fail = (message: string) => {
    const response = back({ githubError: message });
    clearCookie(response, GITHUB_CONNECT_COOKIE);
    clearCookie(response, GITHUB_RETURN_COOKIE);
    return response;
  };

  if (!user) return ApiResponse.redirect(new URL("/login", origin));
  if (!connect) return fail("Connecting GitHub expired or was started in another browser. Try again.");
  if (url.searchParams.get("error")) return fail("GitHub authorization was cancelled.");

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state") ?? "";
  if (!code || !cookieMatches(connect, `${user.id}.${state}`)) {
    return fail("Connecting GitHub expired or was started in another browser. Try again.");
  }

  try {
    const ids = await connectAuthorized(code, origin);
    const response = back({ github: "choose" });
    response.setCookie(GITHUB_INSTALLATIONS_COOKIE, sealInstallationIds(user.id, ids), {
      ...cookieAttributes(),
      maxAge: GITHUB_INSTALLATIONS_TTL_SECONDS,
    });
    // The connect cookie stays: after installing on another account, GitHub's
    // setup URL uses it to bring the user back to their chooser.
    return response;
  } catch (error) {
    if (error instanceof GitStoreError) return fail(error.message);
    throw error;
  }
}
