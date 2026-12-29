import { requireThisComputer, withApi } from "../../../../server/auth-guard.ts";
import { authorizationParams, authorizationResponse, McpOAuthError, redirectTarget } from "../../../../server/mcp-oauth-core.ts";
import { authorizationRequest, createGrant } from "../../../../server/mcp-oauth-store.ts";
import { appOrigin } from "../../../../server/oauth.ts";
import type { AuthorizeDecisionResponse } from "../../../../lib/mcp-oauth/types.ts";

/**
 * What the consent page asks about: the client's name, its parameters as
 * checked, and where allowing it leads. Public: signed-out visitors sign in
 * first and come back. 400 when the app can't be connected.
 */
export const GET = withApi(async (request: Request) => {
  try {
    const query: Record<string, string | string[]> = {};
    for (const [name, value] of new URL(request.url).searchParams) {
      const earlier = query[name];
      query[name] = earlier === undefined ? value : [earlier, value].flat();
    }
    const params = authorizationParams(query);
    const asked = await authorizationRequest(params);
    return Response.json(
      { appName: asked.client.name, params, target: redirectTarget(asked.redirectUri) },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    if (error instanceof McpOAuthError) return Response.json({ error: error.message }, { status: 400 });
    throw error;
  }
});

/**
 * The answer of the consent page (`/oauth/authorize`): the same parameters,
 * checked again, and `decision`. Returns where to send the browser. Needs the
 * browser session, so neither an API key nor an app that is already connected
 * can connect another one, nor can a paired device, whose removal it would
 * outlast; and the cross-site check refuses it from other sites.
 */
export const POST = withApi(async (request: Request) => {
  const user = await requireThisComputer();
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
