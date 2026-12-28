import type { RouteContext } from "../../../../../../http/route.ts";
import { parseSandboxExit, sandboxExited } from "../../../../../../server/dispatch.ts";
import { workerRoute } from "../../../../../../server/worker-http.ts";

/**
 * Worker API: one of the worker's sandboxes stopped, or the provider couldn't
 * create it. 204 also for a run or an attempt that isn't the worker's, which
 * stays as it is.
 *
 * 401: wrong or revoked worker token.
 */
export const POST = (request: Request, ctx: RouteContext<"/api/worker/sandboxes/[runId]/exited">) =>
  workerRoute(request, parseSandboxExit, "{ instanceId, attempt, stage, reason? }", async (worker, exit) => {
    await sandboxExited(worker, (await ctx.params).runId, exit);
    return new Response(null, { status: 204 });
  });
