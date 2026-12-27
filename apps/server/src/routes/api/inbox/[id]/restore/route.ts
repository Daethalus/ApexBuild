import { restoreAllInboxItem } from "../../../../../server/inbox-store.ts";
import { requireUser, withApi } from "../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/** Put one of the caller's archived inbox items back in its workspace inbox. */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/inbox/[id]/restore">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    return (await restoreAllInboxItem(id, user.id))
      ? new Response(null, { status: 204 })
      : Response.json({ error: "Inbox item not found" }, { status: 404 });
  }
);
