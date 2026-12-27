import type { EnvironmentVariableResponse } from "@apex/protocol/env-vars";

import { requireWorkspaceAdmin, withApi } from "../../../../../../server/auth-guard.ts";
import { envVarBody, envVarErrorResponse } from "../../../../../../server/env-vars-http.ts";
import { deleteWorkspaceEnvVar, setWorkspaceEnvVar } from "../../../../../../server/env-vars-store.ts";
import type { SetEnvironmentVariableRequest } from "@apex/protocol/env-vars";
import type { RouteContext } from "../../../../../../http/route.ts";

type Context = RouteContext<"/api/workspaces/[workspace]/environment-variables/[name]">;

/**
 * Add or replace one workspace environment variable: `{ value }`. Workspace
 * admins only. The response never contains the value: runs queued after this
 * get it in their sandbox environment.
 */
export const PUT = withApi(async (request: Request, ctx: Context) => {
  const { workspace, name } = await ctx.params;
  const { user, workspaceId } = await requireWorkspaceAdmin(workspace);
  const input = await envVarBody<SetEnvironmentVariableRequest>(request);
  if (input instanceof Response) return input;
  try {
    const variable = await setWorkspaceEnvVar(workspaceId, user.id, name, input);
    return Response.json({ variable } satisfies EnvironmentVariableResponse);
  } catch (error) {
    return envVarErrorResponse(error);
  }
});

/** Remove one workspace environment variable. Workspace admins only. 204, or 404. */
export const DELETE = withApi(async (_request: Request, ctx: Context) => {
  const { workspace, name } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  try {
    if (!(await deleteWorkspaceEnvVar(workspaceId, name))) {
      return Response.json({ error: "Environment variable not set" }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    return envVarErrorResponse(error);
  }
});
