import type { ConnectorInfo } from "@apex/protocol/connectors";

import { requireWorkspaceAdmin, withApi } from "../../../../../../../server/auth-guard.ts";
import { checkConnector, connectorInfo } from "../../../../../../../server/connectors.ts";
import { connectorErrorResponse } from "../../../../../../../server/connectors-http.ts";
import { appOrigin } from "../../../../../../../server/oauth.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Check a connector: list its tools again (renewing a token if it must) and
 * record what came back. Answers the connector as it is now, with
 * `lastError` when the check failed. Admins only.
 */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/connectors/[id]/check">) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  try {
    await checkConnector(workspaceId, id);
    return Response.json((await connectorInfo(workspaceId, id, appOrigin(request))) satisfies ConnectorInfo);
  } catch (error) {
    return connectorErrorResponse(error);
  }
});
