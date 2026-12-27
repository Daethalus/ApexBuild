import {
  archiveAllInboxItem,
  setAllInboxItemRead,
} from "../../../../server/inbox-store.ts";
import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import type { AllInboxItemPatchRequest } from "../../../../lib/inbox/all-inbox.ts";
import type { RouteContext } from "../../../../http/route.ts";

/**
 * Mark one of the caller's inbox items read or unread, in any workspace.
 * Body: `{ unread: boolean }`. The item must be the caller's; someone else's
 * id is a 404, not a 403, so ids cannot be probed.
 */
export const PATCH = withApi(
  async (request: Request, ctx: RouteContext<"/api/inbox/[id]">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const unread = (body as Partial<AllInboxItemPatchRequest> | null)?.unread;
    if (typeof unread !== "boolean") {
      return Response.json({ error: "`unread` must be a boolean" }, { status: 400 });
    }
    const item = await setAllInboxItemRead(id, user.id, unread);
    return item
      ? Response.json({ item })
      : Response.json({ error: "Inbox item not found" }, { status: 404 });
  }
);

/** Archive one of the caller's inbox items, in any workspace. */
export const DELETE = withApi(
  async (_request: Request, ctx: RouteContext<"/api/inbox/[id]">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    return (await archiveAllInboxItem(id, user.id))
      ? new Response(null, { status: 204 })
      : Response.json({ error: "Inbox item not found" }, { status: 404 });
  }
);
