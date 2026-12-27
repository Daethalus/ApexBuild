import { pinSession, unpinSession } from "../../../../../../../server/sessions-store.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Pin a session to the top of the sidebar, above the "Recent" group. Pinning
 * is reversible and doesn't touch the session's runs; `DELETE` unpins it.
 */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/pin">) => {
    const { workspace, id } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    const result = await pinSession(id, user.id, workspaceId);
    if (result === "not-chat") {
      return Response.json(
        { error: "Only chat sessions can be pinned." },
        { status: 409 }
      );
    }
    if (result === "not-found") {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  });

/** Unpin a session: it returns to its place in the sidebar's "Recent" group. */
export const DELETE = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/pin">) => {
    const { workspace, id } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    if (!(await unpinSession(id, user.id, workspaceId))) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  });
