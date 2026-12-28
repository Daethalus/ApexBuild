import type { RouteContext } from "../../../../../../http/route.ts";
import { requireWorkspaceAdmin, withApi } from "../../../../../../server/auth-guard.ts";
import { imageResponse } from "../../../../../../server/workspace-images-http.ts";
import { rebuildWorkspaceImage } from "../../../../../../server/workspace-images-store.ts";

/** Pull or build the image again on every worker. Workspace admins only. 409 for the default image. */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/image/rebuild">) => {
    const { workspaceId } = await requireWorkspaceAdmin((await ctx.params).workspace);
    return imageResponse(rebuildWorkspaceImage(workspaceId));
  }
);
