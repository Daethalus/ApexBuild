import type { RouteContext } from "../../../../../../http/route.ts";
import { parseSandboxIssueReport, sandboxIssue } from "../../../../../../server/dispatch.ts";
import { workerRoute } from "../../../../../../server/worker-http.ts";

/**
 * Worker API: something the worker noticed about one of its sandboxes, kept
 * as a run issue, e.g. the console of a sandbox the server gave up on, read
 * just before the worker destroyed it. Accepted whatever state the run is in,
 * and never changes it. 204 also for a run that no longer exists or that the
 * worker never held.
 *
 * 401: wrong or revoked worker token.
 */
export const POST = (request: Request, ctx: RouteContext<"/api/worker/sandboxes/[runId]/issues">) =>
  workerRoute(
    request,
    parseSandboxIssueReport,
    "{ instanceId, attempt, kind, message, details? }",
    async (worker, report) => {
      await sandboxIssue(worker, (await ctx.params).runId, report);
      return new Response(null, { status: 204 });
    }
  );
