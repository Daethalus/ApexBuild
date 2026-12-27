// The old address of `/api/sessions?archived=true`. Goes when the web app no longer uses it.
import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import { listAccountSessions } from "../../../../../../server/sessions-store.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/archived">) => {
    const { user, workspaceId } = await requireWorkspace((await ctx.params).workspace);
    return Response.json({ sessions: await listAccountSessions(user.id, { of: { workspaceId }, archived: true }) });
  }
);
