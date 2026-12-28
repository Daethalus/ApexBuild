import { inviteTokenFromPath, safeNextPath } from "../../../../lib/auth/types.ts";
import { isFromDevice } from "../../../../http/context.ts";
import { withApi } from "../../../../server/auth-guard.ts";
import { mode } from "../../../../server/config.ts";
import { configuredOAuthProviders } from "../../../../server/oauth.ts";
import { canRegister } from "../../../../server/registration.ts";
import { remoteAccessOn } from "../../../../server/remote-access.ts";

/**
 * What the sign-in and sign-up pages show: `{ mode, canRegister, providers }`.
 * `next` is the page the visitor is on the way to; an invite link in it lets
 * them register while registration is closed. `pairing` tells another device that
 * it can be paired with this desktop app (docs/architecture.md §5.9); the apps ask
 * for it before they connect to one. Public.
 */
export const GET = withApi(async (request: Request) => {
  const next = safeNextPath(new URL(request.url).searchParams.get("next"));
  return Response.json({
    mode: mode(),
    canRegister: await canRegister(inviteTokenFromPath(next)),
    providers: configuredOAuthProviders(),
    ...(isFromDevice() && remoteAccessOn() && { pairing: true }),
  });
});
