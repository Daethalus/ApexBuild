import { requestCookie } from "../../../../http/context.ts";
import { ApiResponse } from "../../../../http/response.ts";

import { getAuthUser } from "../../../../server/auth-store.ts";
import { GITHUB_CONNECT_COOKIE, refreshInstallationsById } from "../../../../server/github-app-store.ts";
import { appOrigin } from "../../../../server/oauth.ts";

/**
 * GitHub's `setup_url`, after the app is installed or its installation
 * changes. A user in the middle of connecting GitHub goes back through
 * authorization, so the new installation shows up in their chooser.
 * Otherwise the installation named on the URL is re-read for the people
 * already connected to it; the id can be forged, so nothing is bound by it.
 */
export async function GET(request: Request) {
  const origin = appOrigin(request);
  const user = await getAuthUser();
  const connecting = requestCookie(request, GITHUB_CONNECT_COOKIE).split(".")[0] ?? "";

  if (user && connecting === user.id) {
    return ApiResponse.redirect(new URL("/api/account/github/connect", origin));
  }
  if (user) {
    const installationId = Number(new URL(request.url).searchParams.get("installation_id"));
    if (Number.isSafeInteger(installationId) && installationId > 0) {
      await refreshInstallationsById(installationId).catch((err: unknown) => {
        console.warn(
          `[github-app] couldn't refresh installation ${installationId}: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }
  }
  if (!user) return ApiResponse.redirect(new URL("/login", origin));
  // The server's app settings for a server admin; everyone else's own git access.
  return ApiResponse.redirect(new URL(user.serverAdmin ? "/settings/github-app" : "/settings/git-access", origin));
}
