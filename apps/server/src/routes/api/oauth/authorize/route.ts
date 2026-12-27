import { requireBrowserUser, withApi } from "../../../../server/auth-guard.ts";
import { authorizationParams, authorizationResponse, McpOAuthError } from "../../../../server/mcp-oauth-core.ts";
import { authorizationRequest, createGrant } from "../../../../server/mcp-oauth-store.ts";
import { appOrigin } from "../../../../server/oauth.ts";
import type { AuthorizeDecisionResponse } from "../../../../lib/mcp-oauth/types.ts";

/**
 * The answer of the consent page (`/oauth/authorize`): the same parameters,
 * checked again, and `decision`. Returns where to send the browser. Needs the
 * browser session, so neither an API key nor an app that is already connected
 * can connect another one; and `proxy.ts` refuses it from other sites.
 */
export const POST = withApi(async (request: Request) => {
  const user = await requireBrowserUser();
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { decision } = body as { decision?: unknown };
  if (decision !== "allow" && decision !== "deny") {
    return Response.json({ error: '`decision` must be "allow" or "deny"' }, { status: 400 });
  }
  try {
    const asked = await authorizationRequest(authorizationParams(body as Record<string, unknown>));
    const result = decision === "allow" ? { code: await createGrant(user.id, asked) } : { error: "access_denied" };
    return Response.json(
      {
        redirectTo: authorizationResponse(asked.redirectUri, appOrigin(request), asked.state, result),
      } satisfies AuthorizeDecisionResponse,
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    if (error instanceof McpOAuthError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
