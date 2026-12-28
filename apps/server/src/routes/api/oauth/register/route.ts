import { MCP_OAUTH_SCOPE } from "@apex/protocol/mcp-oauth";

import { requireMcpResource } from "../../../../server/mcp-oauth-core.ts";
import { oauthEndpoint, oauthPreflight } from "../../../../server/mcp-oauth-http.ts";
import { registerClient } from "../../../../server/mcp-oauth-store.ts";

/**
 * Dynamic client registration (RFC 7591): an MCP client introduces itself and
 * gets a `client_id`. Open to anyone, and worth nothing until a user allows
 * the client on the consent page. Every client is a public one, whatever
 * authentication it asked for: no secret is issued.
 */
export const POST = oauthEndpoint(async (request) => {
  requireMcpResource();
  const client = await registerClient(await request.json().catch(() => null));
  return {
    client_id: client.id,
    client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
    client_name: client.name,
    redirect_uris: client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: MCP_OAUTH_SCOPE,
  };
}, 201);

export const OPTIONS = oauthPreflight;
