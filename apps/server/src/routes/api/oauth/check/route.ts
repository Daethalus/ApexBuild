import { ApiError, withApi } from "../../../../server/auth-guard.ts";
import { mayStartCall } from "../../../../server/mcp-oauth-store.ts";
import { bearerToken } from "../../../../server/request-auth.ts";

/**
 * Whether the access token in `Authorization` is still good: 204, or 401. The
 * MCP server asks before each request, because only an HTTP 401 makes a
 * client refresh its token.
 */
export const GET = withApi(async () => {
  const token = await bearerToken();
  if (!token || !(await mayStartCall(token))) throw new ApiError("The access token is invalid or expired", 401);
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
});
