import type { RouteContext } from "../../../../../../http/route.ts";
import { ApiError, requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";
import { workspaceImageLog } from "../../../../../../server/workspace-images-store.ts";

/**
 * `?worker=<id>`: the end of the log of the latest pull or build of the current
 * image on that worker, `""` while there is none. Members.
 */
export const GET = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/image/log">) => {
  const { workspaceId } = await requireWorkspace((await ctx.params).workspace);
  const worker = new URL(request.url).searchParams.get("worker");
  if (!worker) throw new ApiError("worker must be a worker's id.", 400);
  return Response.json({ log: await workspaceImageLog(workspaceId, worker) });
});
