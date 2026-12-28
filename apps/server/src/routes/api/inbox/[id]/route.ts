import type { RouteContext } from "../../../../http/route.ts";
import { ApiError, jsonBody, requireUser, withApi } from "../../../../server/auth-guard.ts";
import { archiveInboxItem, setInboxItemRead } from "../../../../server/inbox-store.ts";

/**
 * Mark one of the caller's inbox items read or unread. Body:
 * `{ unread: boolean }`. The item must be the caller's; someone else's id is a
 * 404, not a 403, so ids cannot be probed.
 */
export const PATCH = withApi(async (request: Request, ctx: RouteContext<"/api/inbox/[id]">) => {
  const { id } = await ctx.params;
  const user = await requireUser();
  const unread = ((await jsonBody(request)) as { unread?: unknown } | null)?.unread;
  if (typeof unread !== "boolean") throw new ApiError("`unread` must be a boolean", 400);
  const item = await setInboxItemRead(id, user.id, unread);
  if (!item) throw new ApiError("Inbox item not found", 404);
  return Response.json({ item });
});

/** Archive one of the caller's inbox items. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/inbox/[id]">) => {
  const { id } = await ctx.params;
  const user = await requireUser();
  if (!(await archiveInboxItem(id, user.id))) throw new ApiError("Inbox item not found", 404);
  return new Response(null, { status: 204 });
});
