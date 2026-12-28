import type { ConnectorInfo, ConnectorUpdateRequest } from "@apex/protocol/connectors";

import { requireWorkspaceAdmin, withApi } from "../../../../../../server/auth-guard.ts";
import { connectorInfo, deleteConnector, updateConnector } from "../../../../../../server/connectors.ts";
import { connectorBody, connectorErrorResponse } from "../../../../../../server/connectors-http.ts";
import { appOrigin } from "../../../../../../server/oauth.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

type Context = RouteContext<"/api/workspaces/[workspace]/connectors/[id]">;

/** One connector. Admins only. */
export const GET = withApi(async (request: Request, ctx: Context) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  try {
    return Response.json((await connectorInfo(workspaceId, id, appOrigin(request))) satisfies ConnectorInfo);
  } catch (error) {
    return connectorErrorResponse(error);
  }
});

/**
 * Change a connector: its settings, credentials (a secret left out keeps its
 * stored value), whether it is on, and which tools are off. A change to how
 * ApexBuild reaches the server lists the tools again. Admins only.
 */
export const PATCH = withApi(async (request: Request, ctx: Context) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  const input = await connectorBody<ConnectorUpdateRequest>(request);
  if (input instanceof Response) return input;
  try {
    return Response.json(
      (await updateConnector({ workspaceId, connectorId: id, input, origin: appOrigin(request) })) satisfies ConnectorInfo
    );
  } catch (error) {
    return connectorErrorResponse(error);
  }
});

/** Remove a connector and revoke its OAuth grant (best effort). 204, or 404. Admins only. */
export const DELETE = withApi(async (_request: Request, ctx: Context) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspaceAdmin(workspace);
  try {
    if (!/^[0-9a-f-]{36}$/i.test(id) || !(await deleteConnector(workspaceId, id))) {
      return Response.json({ error: "No such connector in this workspace." }, { status: 404 });
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    return connectorErrorResponse(error);
  }
});
