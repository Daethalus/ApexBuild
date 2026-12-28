import type { RouteContext } from "../../../../../http/route.ts";
import { ApiError, requireUser, withApi } from "../../../../../server/auth-guard.ts";
import { restoreInboxItem } from "../../../../../server/inbox-store.ts";

/** Put one of the caller's archived inbox items back in the inbox. */
export const POST = withApi(async (_request: Request, ctx: RouteContext<"/api/inbox/[id]/restore">) => {
  const { id } = await ctx.params;
  const user = await requireUser();
  if (!(await restoreInboxItem(id, user.id))) throw new ApiError("Inbox item not found", 404);
  return new Response(null, { status: 204 });
});
