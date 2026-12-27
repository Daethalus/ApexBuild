import { deleteApiKey } from "../../../../server/api-keys-store.ts";
import { requireBrowserUser, withApi } from "../../../../server/auth-guard.ts";
import { isUuid } from "../../../../server/db/index.ts";
import type { RouteContext } from "../../../../http/route.ts";

/**
 * Revoke a key for good. The token stops authenticating immediately; a key
 * that isn't this user's (or doesn't exist) is a 404, like an unknown one.
 */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/api-keys/[id]">) => {
  const user = await requireBrowserUser();
  const { id } = await ctx.params;
  const deleted = isUuid(id) && (await deleteApiKey(user.id, id));
  return deleted
    ? new Response(null, { status: 204 })
    : Response.json({ error: "API key not found" }, { status: 404 });
});
