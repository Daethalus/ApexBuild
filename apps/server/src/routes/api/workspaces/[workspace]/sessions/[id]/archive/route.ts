import { archiveSession, unarchiveSession } from "../../../../../../../server/sessions-store.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Archive a session: it leaves the sidebar and waits under Settings →
 * Archived sessions until it is restored. Nothing is removed, so it can be
 * undone; deleting it for good is `DELETE /sessions/:id`.
 */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/archive">) => {
    const { workspace, id } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    const result = await archiveSession(id, user.id, workspaceId);
    if (result === "not-chat") {
      return Response.json(
        { error: "Only chat sessions can be archived." },
        { status: 409 }
      );
    }
    if (result === "not-found") {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  });

/** Restore an archived session to the sidebar. */
export const DELETE = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/archive">) => {
    const { workspace, id } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    if (!(await unarchiveSession(id, user.id, workspaceId))) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  });
