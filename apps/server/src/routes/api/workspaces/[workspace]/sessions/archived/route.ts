import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import { listArchivedSessions } from "../../../../../../server/sessions-store.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * This user's archived sessions in the workspace, most recently archived
 * first. Shown under Settings → Archived sessions, where they can be restored
 * or deleted for good.
 */
export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/archived">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    return Response.json({ sessions: await listArchivedSessions(user.id, workspaceId) });
  });
