import { requireWorkspace, withApi } from "../../../../../../../../server/auth-guard.ts";
import { getWorkflowRun, WorkflowError } from "../../../../../../../../server/workflow-runs.ts";
import type { WorkflowRunResponse } from "@apex/protocol/workflows";
import type { RouteContext } from "../../../../../../../../http/route.ts";

/** `?afterLog=<id>`: only return log lines newer than that id (a whole number). */
function parseAfterLog(value: string | null): number | null | "invalid" {
  if (value === null) return null;
  if (!/^\d+$/.test(value)) return "invalid";
  const id = Number(value);
  return Number.isSafeInteger(id) && id >= 0 ? id : "invalid";
}

/** One run with its nodes and a page of logs; `?afterLog=` resumes the log. */
export const GET = withApi(
  async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]/runs/[runId]">) => {
    const { workspace, id, runId } = await ctx.params;
    const { workspaceId } = await requireWorkspace(workspace);
    const afterLog = parseAfterLog(new URL(request.url).searchParams.get("afterLog"));
    if (afterLog === "invalid") {
      return Response.json({ error: "`afterLog` must be a non-negative integer" }, { status: 400 });
    }
    try {
      const run = await getWorkflowRun(id, runId, workspaceId, afterLog ?? undefined);
      return Response.json({ run } satisfies WorkflowRunResponse);
    } catch (err) {
      if (err instanceof WorkflowError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }
  }
);
