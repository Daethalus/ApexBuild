import { deleteSession, getSession } from "../../../../../../server/sessions-store.ts";
import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/** Fetch one session with its messages, agent details and subagents. */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  const session = await getSession(id, user.id, workspaceId);
  if (!session) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }
  return Response.json({ session });
});

/**
 * Permanently remove a session, stopping its active run and closing its event
 * streams. The sidebar offers this as the second option, after archiving; it
 * is also how Settings → Archived sessions deletes a session for good.
 */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  const result = await deleteSession(id, user.id, workspaceId);
  if (result === "subagent") {
    return Response.json(
      { error: "Subagent sessions are read-only. Delete the manager session instead." },
      { status: 409 }
    );
  }
  if (result === "task") {
    return Response.json(
      { error: "This conversation belongs to a task. Delete the task instead." },
      { status: 409 }
    );
  }
  if (result === "not-found") {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }
  return new Response(null, { status: 204 });
});
