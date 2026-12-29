import type { WorkspaceImage } from "@apex/protocol/workspace-image";

import type { RouteContext } from "../../../../../http/route.ts";
import { jsonBody, requireWorkspace, requireWorkspaceAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { imageResponse } from "../../../../../server/workspace-images-http.ts";
import { getWorkspaceImage, setWorkspaceImage } from "../../../../../server/workspace-images-store.ts";

type Context = RouteContext<"/api/workspaces/[workspace]/image">;

/** The image the workspace's runs start from, and where each worker is with it. Members. */
export const GET = withApi(async (_request: Request, ctx: Context) => {
  const { workspaceId } = await requireWorkspace((await ctx.params).workspace);
  return Response.json((await getWorkspaceImage(workspaceId)) satisfies WorkspaceImage);
});

/**
 * Choose the image: an `ImageSource`. Workspace admins only. A Dockerfile's
 * repository is read with the git access of whoever saves it.
 */
export const PUT = withApi(async (request: Request, ctx: Context) => {
  const { workspaceId, user } = await requireWorkspaceAdmin((await ctx.params).workspace);
  return imageResponse(setWorkspaceImage(workspaceId, user.id, await jsonBody(request)));
});
