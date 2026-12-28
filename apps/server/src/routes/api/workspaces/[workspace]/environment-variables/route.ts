import type { EnvironmentVariablesInfo } from "@apex/protocol/env-vars";

import { requireWorkspace, withApi } from "../../../../../server/auth-guard.ts";
import { envVarErrorResponse } from "../../../../../server/env-vars-http.ts";
import { environmentVariablesInfo } from "../../../../../server/env-vars-store.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/**
 * The workspace's environment variables:
 * names and metadata only, never values. Any member may see the names;
 * admins add, change and delete them.
 */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/environment-variables">) => {
  const { workspace } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);
  try {
    return Response.json((await environmentVariablesInfo(workspaceId)) satisfies EnvironmentVariablesInfo);
  } catch (error) {
    return envVarErrorResponse(error);
  }
});
