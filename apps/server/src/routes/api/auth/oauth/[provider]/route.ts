import { randomBytes } from "node:crypto";
import { ApiResponse } from "../../../../../http/response.ts";

import { oauthNextCookie, oauthStateCookie } from "../../../../../lib/auth/constants.ts";
import { isOAuthProvider, safeNextPath } from "../../../../../lib/auth/types.ts";
import { clearCookie, cookieAttributes } from "../../../../../server/auth-cookies.ts";
import { authorizeUrl, oauthConfigured, providerLabel } from "../../../../../server/oauth.ts";
import type { RouteContext } from "../../../../../http/route.ts";

const STATE_TTL_SECONDS = 600;

/**
 * Start a GitHub or Google sign-in. Sets a short-lived `state` cookie and
 * redirects to the provider; the callback verifies the state it returns.
 */
export async function GET(
  request: Request,
  ctx: RouteContext<"/api/auth/oauth/[provider]">
) {
  const { provider } = await ctx.params;
  if (!isOAuthProvider(provider)) {
    return Response.json({ error: "Unknown sign-in provider" }, { status: 404 });
  }
  if (!oauthConfigured(provider)) {
    return Response.json(
      { error: `${providerLabel(provider)} sign-in is not configured` },
      { status: 503 }
    );
  }
  const state = randomBytes(24).toString("base64url");
  const next = safeNextPath(new URL(request.url).searchParams.get("next"));
  const response = ApiResponse.redirect(authorizeUrl(provider, request, state));
  response.setCookie(oauthStateCookie(), `${provider}:${state}`, {
    ...cookieAttributes(),
    maxAge: STATE_TTL_SECONDS,
  });
  if (next) {
    response.setCookie(oauthNextCookie(), next, { ...cookieAttributes(), maxAge: STATE_TTL_SECONDS });
  } else {
    clearCookie(response, oauthNextCookie());
  }
  return response;
}
