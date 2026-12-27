import { requireUser, withApi } from "../../../../../../server/auth-guard.ts";
import { stopDirectorRun } from "../../../../../../server/director-store.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * "Stop all" for a director session: cancel its active run and anything the
 * run started. Resolved by owner and `kind = 'director'`.
 */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/director/sessions/[id]/stop">) => {
    const { id } = await ctx.params;
    const user = await requireUser();
    if (!(await stopDirectorRun(id, user.id))) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    return Response.json({ stopped: true }, { status: 202 });
  }
);
