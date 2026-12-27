import { requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";
import { createSession, listSessions } from "../../../../../server/sessions-store.ts";
import type { CreateSessionRequest } from "@apex/protocol/sessions";
import type { RouteContext } from "../../../../../http/route.ts";

/** List sessions, most recently updated first. */
export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    return Response.json({ sessions: await listSessions(user.id, workspaceId) });
  });

/** Create an empty session. Body: `{ title?: string }` (optional). */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    let body: CreateSessionRequest = {};
    const raw = await request.text();
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
    }
    if (body.title !== undefined && typeof body.title !== "string") {
      return Response.json({ error: "`title` must be a string" }, { status: 400 });
    }
    const session = await createSession(body.title, workspaceId, user.id);
    return Response.json({ session }, { status: 201 });
  });
