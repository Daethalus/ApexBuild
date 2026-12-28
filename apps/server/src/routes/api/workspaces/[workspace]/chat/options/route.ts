import { requireWorkspace, withApi } from "../../../../../../server/auth-guard.ts";

import { listAgents } from "../../../../../../server/agents-store.ts";
import { fileLimits } from "../../../../../../server/files/config.ts";
import type { ChatOptions } from "@apex/protocol/sessions";
import type { RouteContext } from "../../../../../../http/route.ts";

/** The signed-in member's manager agents and file limits for the chat composer. */
export const GET = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/chat/options">) => {
    const { workspace } = await ctx.params;
    const { user, workspaceId } = await requireWorkspace(workspace);
    return Response.json({
      managers: await listAgents({ workspaceId, userId: user.id }, "manager"),
      files: fileLimits(),
    } satisfies ChatOptions);
  });
