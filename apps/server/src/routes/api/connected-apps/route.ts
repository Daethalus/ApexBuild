import { requireBrowserUser, withApi } from "../../../server/auth-guard.ts";
import { mcpResource } from "../../../server/mcp-oauth-core.ts";
import { listConnectedApps } from "../../../server/mcp-oauth-store.ts";
import type { ConnectedAppsResponse } from "../../../lib/mcp-oauth/types.ts";

/**
 * The MCP clients signed in to this account with OAuth. Browser session only,
 * like the API keys they are listed next to.
 */
export const GET = withApi(async () => {
  const user = await requireBrowserUser();
  return Response.json({
    mcpUrl: mcpResource(),
    apps: await listConnectedApps(user.id),
  } satisfies ConnectedAppsResponse);
});
