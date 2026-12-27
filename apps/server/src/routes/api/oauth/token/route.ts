import { oauthEndpoint, oauthForm, oauthPreflight } from "../../../../server/mcp-oauth-http.ts";
import { exchangeToken } from "../../../../server/mcp-oauth-store.ts";

/** The token endpoint: an authorization code or a refresh token for new tokens. */
export const POST = oauthEndpoint(async (request) => exchangeToken(await oauthForm(request)));

export const OPTIONS = oauthPreflight;
