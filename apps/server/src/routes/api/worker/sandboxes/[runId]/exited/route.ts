import {
  parseSandboxExit,
  rejectWorkerRequest,
  sandboxExited,
  WorkerError,
} from "../../../../../../server/dispatch.ts";
import type { RouteContext } from "../../../../../../http/route.ts";

/**
 * Worker API: one of the worker's sandboxes stopped, or the provider couldn't
 * create it. A stale worker or attempt is ignored with 204.
 *
 * 401: wrong worker token. 409: another process took this worker id over.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/worker/sandboxes/[runId]/exited">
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
  const exit = parseSandboxExit(body);
  if (!exit) {
    return Response.json(
      { error: "Body must be { workerId, instanceId, attempt, stage, reason? }." },
      { status: 400 }
    );
  }

  try {
    await sandboxExited(
      { workerId: exit.workerId, instanceId: exit.instanceId },
      runId,
      exit
    );
    return new Response(null, { status: 204 });
  } catch (err) {
    if (err instanceof WorkerError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
