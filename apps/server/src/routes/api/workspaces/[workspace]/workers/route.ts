import type { WorkspaceWorkersResponse } from "@apex/protocol/workers";

import type { RouteContext } from "../../../../../http/route.ts";
import { requireWorkspaceAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { listWorkspaceWorkers } from "../../../../../server/workers-store.ts";

/** The workers the workspace can choose from (`PATCH /api/workspaces/:workspace` with `workers`). Admins only. */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workers">) => {
  const { workspaceId } = await requireWorkspaceAdmin((await ctx.params).workspace);
  return Response.json({ workers: await listWorkspaceWorkers(workspaceId) } satisfies WorkspaceWorkersResponse);
});
