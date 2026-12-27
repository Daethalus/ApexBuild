// The old address of `/api/sessions`. Goes when the web app no longer uses it.
import { ApiError, requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";
import { createSession, listAccountSessions } from "../../../../../server/sessions-store.ts";
import type { RouteContext } from "../../../../../http/route.ts";

type Context = RouteContext<"/api/workspaces/[workspace]/sessions">;

/** The workspace's chats, pinned ones first (last pinned first), then by last change. */
export const GET = withApi(async (_request: Request, ctx: Context) => {
  const { user, workspaceId } = await requireWorkspace((await ctx.params).workspace);
  const sessions = await listAccountSessions(user.id, { of: { workspaceId } });
  sessions.sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? ""));
  return Response.json({ sessions });
});

/** Create an empty session. Body: `{ title?: string }` (optional). */
export const POST = withApi(async (request: Request, ctx: Context) => {
  const { user, workspaceId } = await requireWorkspace((await ctx.params).workspace);
  const raw = await request.text();
  let title: unknown;
  try {
    title = raw ? JSON.parse(raw).title : undefined;
  } catch {
    throw new ApiError("Invalid JSON body", 400);
  }
  if (title !== undefined && typeof title !== "string") throw new ApiError("`title` must be a string", 400);
  return Response.json({ session: await createSession(title, workspaceId, user.id) }, { status: 201 });
});
