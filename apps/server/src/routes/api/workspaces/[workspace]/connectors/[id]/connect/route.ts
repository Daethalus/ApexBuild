import type { ConnectorConnectResponse } from "@apex/protocol/connectors";

import { requireWorkspaceAdmin, withApi } from "../../../../../../../server/auth-guard.ts";
import { beginConnectorSignIn } from "../../../../../../../server/connectors.ts";
import { connectorErrorResponse } from "../../../../../../../server/connectors-http.ts";
import { appOrigin } from "../../../../../../../server/oauth.ts";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Start signing an OAuth connector in: answers
 * `{ authorizationUrl }`, the server's sign-in page. The browser comes back
 * to `/api/connectors/callback`, where only the admin who started it can
 * finish it. Admins only.
 */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/connectors/[id]/connect">) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId, user } = await requireWorkspaceAdmin(workspace);
  try {
    const { authorizationUrl } = await beginConnectorSignIn({
      workspaceId,
      connectorId: id,
      userId: user.id,
      origin: appOrigin(request),
    });
    return Response.json({ authorizationUrl } satisfies ConnectorConnectResponse);
  } catch (error) {
    return connectorErrorResponse(error);
  }
});
