import { RunError, startRun } from "../../../../../../../server/runs.ts";
import { requireWorkspace, withApi } from "../../../../../../../server/auth-guard.ts";
import type { ChatRequest, StartRunResponse } from "@apex/protocol/sessions";
import type { RouteContext } from "../../../../../../../http/route.ts";

/**
 * Send a message (or regenerate the last reply). Records the user's turn,
 * queues the run and returns immediately with 202. A message written while
 * another run is still working doesn't start a run: it waits in the session's
 * queue and starts when that run ends, so the
 * response carries `queued` instead of `run`. A worker claims a run and
 * creates its sandbox. Progress is delivered on `GET /api/sessions/:id/events`,
 * not on this response, so the run keeps going if the browser navigates away
 * or reloads.
 */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/workspaces/[workspace]/sessions/[id]/runs">) => {
  const { workspace, id } = await ctx.params;
  const { user, workspaceId } = await requireWorkspace(workspace);

  let body: ChatRequest;
  try {
    body = (await request.json()) as ChatRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    const result = await startRun(id, body, workspaceId, user.id);
    return Response.json(result satisfies StartRunResponse, { status: 202 });
  } catch (err) {
    if (err instanceof RunError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
});
