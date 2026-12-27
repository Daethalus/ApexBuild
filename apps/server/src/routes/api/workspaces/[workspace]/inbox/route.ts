import {
  archiveAllInbox,
  listInbox,
  markAllInboxRead,
  unreadInboxCount,
} from "../../../../../server/inbox-store.ts";
import { requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";
import type { ArchivedInboxResponse, InboxResponse } from "../../../../../lib/inbox/types.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/** This user's inbox in the workspace the URL names, plus their unread count.
 *  With `?archived=true`, the items archiving moved out of the inbox instead. */
export const GET = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/inbox">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    if (new URL(request.url).searchParams.get("archived") === "true") {
      const items = await listInbox(workspaceId, user.id, { archived: true });
      return Response.json({ items } satisfies ArchivedInboxResponse);
    }
    const [items, unread] = await Promise.all([
      listInbox(workspaceId, user.id),
      unreadInboxCount(workspaceId, user.id),
    ]);
    return Response.json({ items, unread } satisfies InboxResponse);
  });

/** Mark every unread item read, or archive the whole inbox.
 *  Body: `{ action: "read-all" | "archive-all" }`. */
export const PATCH = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/inbox">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const action = (body as { action?: unknown } | null)?.action;
    if (action === "archive-all") {
      const archived = await archiveAllInbox(workspaceId, user.id);
      return Response.json({ archived });
    }
    if (action !== "read-all") {
      return Response.json(
        { error: "`action` must be read-all or archive-all" },
        { status: 400 }
      );
    }
    const unread = await markAllInboxRead(workspaceId, user.id);
    return Response.json({ marked: unread });
  });
