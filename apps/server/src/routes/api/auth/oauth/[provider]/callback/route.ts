import { requestCookie } from "../../../../../../http/context.ts";
import { ApiResponse } from "../../../../../../http/response.ts";

import { oauthNextCookie, oauthStateCookie } from "../../../../../../lib/auth/constants.ts";
import { inviteTokenFromPath, isOAuthProvider, safeNextPath } from "../../../../../../lib/auth/types.ts";
import { signedInDestination } from "../../../../../../server/auth-page.ts";
import { AuthError, createAuthSession, findOrCreateOAuthUser } from "../../../../../../server/auth-store.ts";
import { clearCookie, setAuthCookie } from "../../../../../../server/auth-cookies.ts";
import {
  appOrigin,
  exchangeOAuthCode,
  oauthConfigured,
  oauthRedirectUri,
  providerLabel,
} from "../../../../../../server/oauth.ts";

/**
 * OAuth callback. Verifies the state cookie, exchanges the code, then signs in
 * the linked account (creating it on first sign-in, if sign-up is open or the
 * sign-in came from an invite link). New accounts continue to the welcome
 * setup at `/onboarding`; everyone else lands on the dashboard at `/`.
 */
export async function GET(
  request: Request,
  ctx: RouteContext<"/api/auth/oauth/[provider]/callback">
) {
  const { provider } = await ctx.params;
  const origin = appOrigin(request);
  const url = new URL(request.url);
  const next = safeNextPath(requestCookie(request, oauthNextCookie()));
  const fail = (message: string) => {
    const destination = new URL("/login", origin);
    destination.searchParams.set("error", message);
    if (next) destination.searchParams.set("next", next);
    const response = ApiResponse.redirect(destination);
    clearCookie(response, oauthStateCookie());
    clearCookie(response, oauthNextCookie());
    return response;
  };

  if (!isOAuthProvider(provider)) return fail("Unknown sign-in provider");
  if (!oauthConfigured(provider)) {
    return fail(`${providerLabel(provider)} sign-in is not configured`);
  }
  const providerError = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  if (providerError) return fail(`${providerLabel(provider)} sign-in was cancelled`);

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expected = requestCookie(request, oauthStateCookie());
  if (!code || !state || !expected || expected !== `${provider}:${state}`) {
    return fail("The sign-in request expired. Try again.");
  }

  try {
    const profile = await exchangeOAuthCode(provider, code, oauthRedirectUri(provider, request));
    const { user, created } = await findOrCreateOAuthUser({
      provider,
      providerAccountId: profile.providerAccountId,
      email: profile.email,
      name: profile.name,
      avatarUrl: profile.avatarUrl,
      invite: inviteTokenFromPath(next),
    });
    const session = await createAuthSession(user.id);
    const destination = next && !inviteTokenFromPath(next)
      ? next
      : created
        ? "/onboarding"
        : await signedInDestination();
    const response = ApiResponse.redirect(new URL(destination, origin));
    setAuthCookie(response, session.token, session.expiresAt);
    clearCookie(response, oauthStateCookie());
    clearCookie(response, oauthNextCookie());
    return response;
  } catch (error) {
    if (error instanceof AuthError) return fail(error.message);
    throw error;
  }
}
