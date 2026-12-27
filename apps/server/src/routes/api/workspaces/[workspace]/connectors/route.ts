import type { ConnectorCreateRequest, ConnectorInfo, ConnectorsInfo } from "@apex/protocol/connectors";

import { requireWorkspaceAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { connectorsInfo, createConnector } from "../../../../../server/connectors.ts";
import { connectorBody, connectorErrorResponse } from "../../../../../server/connectors-http.ts";
import { appOrigin } from "../../../../../server/oauth.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/** The workspace's connectors. Admins only. */
export const GET = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/connectors">) => {
  const { workspace } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  try {
    return Response.json((await connectorsInfo(workspaceId, appOrigin(request))) satisfies ConnectorsInfo);
  } catch (error) {
    return connectorErrorResponse(error);
  }
});

/**
 * Add a connector: a remote MCP server and how to authenticate to it. Unless
 * it signs in with OAuth, its tools are listed right away (a failure is the
 * answer's `lastError`). 201 with the connector. Admins only.
 */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/connectors">) => {
  const { workspace } = await ctx.params;
  const { workspaceId, user } = await requireWorkspaceAdmin(workspace);
  const input = await connectorBody<ConnectorCreateRequest>(request);
  if (input instanceof Response) return input;
  try {
    const created = await createConnector({ workspaceId, userId: user.id, input, origin: appOrigin(request) });
    return Response.json(created satisfies ConnectorInfo, { status: 201 });
  } catch (error) {
    return connectorErrorResponse(error);
  }
});
