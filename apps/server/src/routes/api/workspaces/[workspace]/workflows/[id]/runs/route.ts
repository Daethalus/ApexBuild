import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import {
  getWorkflowRuns,
  startWorkflowRun,
  WorkflowError,
} from "../../../../../../../server/workflow-runs.ts";
import type { WorkflowRunsResponse, WorkflowRunStartResponse } from "@apex/protocol/workflows";
import type { RouteContext } from "../../../../../../../http/route.ts";

const fail = (err: unknown) =>
  err instanceof WorkflowError
    ? Response.json({ error: err.message }, { status: err.status })
    : null;

/** The workflow's runs, newest first. */
export const GET = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]/runs">) => {
  const { workspace, id } = await ctx.params;
  const { workspaceId } = await requireWorkspace(workspace);
  try {
    const runs = await getWorkflowRuns(id, workspaceId);
    return Response.json({ runs } satisfies WorkflowRunsResponse);
  } catch (err) {
    const response = fail(err);
    if (response) return response;
    throw err;
  }
});

/**
 * Run the workflow now (its manual trigger). Members can run. The graph is
 * executed by the backend; agent nodes queue ordinary runs for the workers.
 */
export const POST = withApi(async (_request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/workflows/[id]/runs">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);
  try {
    const run = await startWorkflowRun(id, workspaceId, user.id);
    return Response.json({ run } satisfies WorkflowRunStartResponse, { status: 201 });
  } catch (err) {
    const response = fail(err);
    if (response) return response;
    throw err;
  }
});
