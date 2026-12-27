import { inviteTokenFromPath, safeNextPath } from "../../../../lib/auth/types.ts";
import { withApi } from "../../../../server/auth-guard.ts";
import { mode } from "../../../../server/config.ts";
import { configuredOAuthProviders } from "../../../../server/oauth.ts";
import { canRegister } from "../../../../server/registration.ts";

/**
 * What the sign-in and sign-up pages show: `{ mode, canRegister, providers }`.
 * `next` is the page the visitor is on the way to; an invite link in it lets
 * them register while registration is closed. Public.
 */
export const GET = withApi(async (request: Request) => {
  const next = safeNextPath(new URL(request.url).searchParams.get("next"));
  return Response.json({
    mode: mode(),
    canRegister: await canRegister(inviteTokenFromPath(next)),
    providers: configuredOAuthProviders(),
  });
});
