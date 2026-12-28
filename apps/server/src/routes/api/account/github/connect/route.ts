import { requestCookie } from "../../../../../http/context.ts";
import { ApiResponse } from "../../../../../http/response.ts";

import { ONLY_AT_THE_COMPUTER, requireUser } from "../../../../../server/auth-guard.ts";
import { cookieAttributes } from "../../../../../server/auth-cookies.ts";
import { GitStoreError } from "../../../../../server/git-store-error.ts";
import {
  connectStart,
  GIT_ACCESS_PATH,
  GITHUB_CONNECT_COOKIE,
  GITHUB_RETURN_COOKIE,
  GITHUB_STATE_TTL_SECONDS,
  gitHubReturnCookieValue,
  gitHubReturnPath,
} from "../../../../../server/github-app-store.ts";
import { appOrigin } from "../../../../../server/oauth.ts";

/**
 * Connect GitHub: send the
 * signed-in user to authorize the server's app, so GitHub can say which
 * installations they may use. The connection becomes part of their own git
 * access, in every workspace. Their id and the state wait in a cookie for
 * `/api/github-app/authorized`; a return cookie says whether the round trip
 * lands on the welcome setup (`?returnTo=/onboarding`) or Git access settings.
 */
export async function GET(request: Request) {
  const origin = appOrigin(request);
  const url = new URL(request.url);
  const requested = url.searchParams.get("returnTo");
  // GitHub's setup URL resumes here without a query: keep the destination the
  // flow started with so installing on another account returns to it too.
  const returnTo = gitHubReturnPath(
    requested !== null ? requested : requestCookie(request, GITHUB_RETURN_COOKIE),
    GIT_ACCESS_PATH
  );
  const fail = (message: string) => {
    const destination = new URL(returnTo, origin);
    destination.searchParams.set("githubError", message);
    return ApiResponse.redirect(destination);
  };

  let userId: string;
  try {
    const user = await requireUser();
    // The app on GitHub knows the computer's own address alone.
    if (user.viaDevice) return fail(ONLY_AT_THE_COMPUTER);
    userId = user.id;
  } catch {
    return ApiResponse.redirect(new URL("/login", origin));
  }

  try {
    const { state, url: authorizeUrl } = await connectStart(origin);
    const response = ApiResponse.redirect(authorizeUrl);
    response.setCookie(GITHUB_CONNECT_COOKIE, `${userId}.${state}`, {
      ...cookieAttributes(),
      maxAge: GITHUB_STATE_TTL_SECONDS,
    });
    response.setCookie(GITHUB_RETURN_COOKIE, gitHubReturnCookieValue(returnTo), {
      ...cookieAttributes(),
      maxAge: GITHUB_STATE_TTL_SECONDS,
    });
    return response;
  } catch (error) {
    if (error instanceof GitStoreError) return fail(error.message);
    throw error;
  }
}
