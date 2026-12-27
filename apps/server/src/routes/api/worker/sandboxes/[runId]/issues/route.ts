import {
  parseSandboxIssueReport,
  rejectWorkerRequest,
  sandboxIssue,
  WorkerError,
} from "../../../../../../server/dispatch.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Worker API: something the worker noticed about one of its sandboxes, kept
 * as a run issue, e.g. the console of a sandbox the
 * backend gave up on, read just before the worker destroyed it. Accepted
 * whatever state the run is in, and never changes it. 204 also for a run
 * that no longer exists.
 *
 * 401: wrong worker token. 409: another process took this worker id over.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/worker/sandboxes/[runId]/issues">
) {
  const denied = rejectWorkerRequest(request);
  if (denied) return denied;

  const { runId } = await ctx.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const report = parseSandboxIssueReport(body);
  if (!report) {
    return Response.json(
      { error: "Body must be { workerId, instanceId, attempt, kind, message, details? }." },
      { status: 400 }
    );
  }

  try {
    await sandboxIssue({ workerId: report.workerId, instanceId: report.instanceId }, runId, report);
    return new Response(null, { status: 204 });
  } catch (err) {
    if (err instanceof WorkerError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
