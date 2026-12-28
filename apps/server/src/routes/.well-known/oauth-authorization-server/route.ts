import { authorizationServerMetadata } from "../../../server/mcp-oauth-core.ts";
import { oauthEndpoint, oauthPreflight } from "../../../server/mcp-oauth-http.ts";
import { appOrigin } from "../../../server/oauth.ts";

/**
 * Where MCP clients find ApexBuild's OAuth endpoints (RFC 8414). The MCP
 * endpoint's own metadata sends them here.
 */
export const GET = oauthEndpoint(async (request) => authorizationServerMetadata(appOrigin(request)));

export const OPTIONS = oauthPreflight;
