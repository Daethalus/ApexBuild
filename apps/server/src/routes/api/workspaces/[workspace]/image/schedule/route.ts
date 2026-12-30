import type { RouteContext } from "../../../../../../http/route.ts";
import { jsonBody, requireWorkspaceAdmin, withApi } from "../../../../../../server/auth-guard.ts";
import { imageResponse } from "../../../../../../server/workspace-images-http.ts";
import { setRebuildSchedule } from "../../../../../../server/workspace-images-store.ts";

/**
 * When the image is made again by itself: `{ schedule }`, a `RebuildSchedule` or
 * null. Starts nothing now. Workspace admins only. 409 for the default image.
 */
export const PUT = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/image/schedule">) => {
    const { workspaceId } = await requireWorkspaceAdmin((await ctx.params).workspace);
    return imageResponse(setRebuildSchedule(workspaceId, await jsonBody(request)));
  }
);
