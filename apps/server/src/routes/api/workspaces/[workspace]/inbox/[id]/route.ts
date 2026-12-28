import {
  archiveInboxItem,
  setInboxItemRead,
} from "../../../../../../server/inbox-store.ts";
import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/** Mark one of this user's inbox items read or unread. Body: `{ unread: boolean }`. */
export const PATCH = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/inbox/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const unread = (body as { unread?: unknown } | null)?.unread;
  if (typeof unread !== "boolean") {
    return Response.json({ error: "`unread` must be a boolean" }, { status: 400 });
  }
  const item = await setInboxItemRead(id, workspaceId, user.id, unread);
  return item
    ? Response.json({ item })
    : Response.json({ error: "Inbox item not found" }, { status: 404 });
});

/** Archive one of this user's inbox items. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/inbox/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  return (await archiveInboxItem(id, workspaceId, user.id))
    ? new Response(null, { status: 204 })
    : Response.json({ error: "Inbox item not found" }, { status: 404 });
});
