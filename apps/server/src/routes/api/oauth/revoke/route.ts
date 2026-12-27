import { oauthEndpoint, oauthForm, oauthPreflight } from "../../../../server/mcp-oauth-http.ts";
import { revokeToken } from "../../../../server/mcp-oauth-store.ts";

/** A client signs out (RFC 7009). An unknown token is a success too, as the RFC asks. */
export const POST = oauthEndpoint(async (request) => {
  const { token, client_id: clientId } = await oauthForm(request);
  await revokeToken(token, clientId);
  return {};
});

export const OPTIONS = oauthPreflight;
