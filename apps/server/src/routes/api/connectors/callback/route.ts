import { ApiResponse } from "../../../../http/response.ts";

import { getAuthUser } from "../../../../server/auth-store.ts";
import { completeConnectorSignIn } from "../../../../server/connectors.ts";
import { appOrigin } from "../../../../server/oauth.ts";
import { SecretError } from "../../../../server/secrets.ts";
import { firstWorkspace } from "../../../../server/workspaces-store.ts";

/**
 * An OAuth connector's redirect: `?code&state`, or
 * `?error&state` when the sign-in was refused. Only the browser of the admin
 * who started the sign-in can finish it. Back to Settings → Connectors either
 * way, with `connector=<id>` and `connected=1` or `connectorError=…` for the
 * page to show.
 */
export async function GET(request: Request) {
  const origin = appOrigin(request);
  const params = new URL(request.url).searchParams;
  const user = await getAuthUser();
  if (!user) {
    const login = new URL("/login", origin);
    login.searchParams.set("next", `${new URL(request.url).pathname}?${params.toString()}`);
    return ApiResponse.redirect(login);
  }
  let outcome: Awaited<ReturnType<typeof completeConnectorSignIn>>;
  try {
    outcome = await completeConnectorSignIn({
      state: params.get("state") ?? "",
      code: params.get("code"),
      error: params.get("error_description") || params.get("error"),
      userId: user.id,
    });
  } catch (error) {
    // The grant couldn't be stored (no APEX_SECRETS_KEY in production, …): say so on the page.
    if (!(error instanceof SecretError)) throw error;
    outcome = { workspaceSlug: null, connectorId: null, error: error.message };
  }
  const slug = outcome.workspaceSlug ?? (await firstWorkspace(user.id))?.slug;
  const destination = new URL(slug ? `/${slug}/settings/connectors` : "/", origin);
  if (outcome.connectorId) destination.searchParams.set("connector", outcome.connectorId);
  if (outcome.error) destination.searchParams.set("connectorError", outcome.error);
  else destination.searchParams.set("connected", "1");
  return ApiResponse.redirect(destination);
}
