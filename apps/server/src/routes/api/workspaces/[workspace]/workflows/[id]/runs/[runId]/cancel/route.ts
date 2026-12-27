import { requireWorkspace, withApi } from "../../../../../../../../../server/auth-guard.ts";
import { cancelWorkflowRun, WorkflowError } from "../../../../../../../../../server/workflow-runs.ts";
import type { WorkflowRunStartResponse } from "@apex/protocol/workflows";
import type { RouteContext } from "../../../../../../../../../http/route.ts";

/** Cancel a run. Members can cancel. Idempotent: returns the run as it now is. */
export const POST = withApi(
  async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]/runs/[runId]/cancel">) => {
    const { workspace, id, runId } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    try {
      const run = await cancelWorkflowRun(id, runId, workspaceId);
      return Response.json({ run } satisfies WorkflowRunStartResponse);
    } catch (err) {
      if (err instanceof WorkflowError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }
);
