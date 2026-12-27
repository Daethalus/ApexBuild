import { unarchiveInboxItem } from "../../../../../../../server/inbox-store.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/** Put one of this user's archived inbox items back in the inbox. */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/inbox/[id]/restore">) => {
    const { workspace, id } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    return (await unarchiveInboxItem(id, workspaceId, user.id))
      ? new Response(null, { status: 204 })
      : Response.json({ error: "Inbox item not found" }, { status: 404 });
  });
