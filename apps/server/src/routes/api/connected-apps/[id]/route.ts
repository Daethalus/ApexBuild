import { requireBrowserUser, withApi } from "../../../../server/auth-guard.ts";
import { isUuid } from "../../../../server/db/index.ts";
import { disconnectApp } from "../../../../server/mcp-oauth-store.ts";
import type { RouteContext } from "../../../../http/route.ts";

/** Disconnect an app from this account: its tokens stop working at once. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/connected-apps/[id]">) => {
  const user = await requireBrowserUser();
  const { id } = await ctx.params;
  const disconnected = isUuid(id) && (await disconnectApp(user.id, id));
  return disconnected
    ? new Response(null, { status: 204 })
    : Response.json({ error: "Connected app not found" }, { status: 404 });
});
