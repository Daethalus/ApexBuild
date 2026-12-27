import {
  heartbeat,
  parseHeartbeat,
  rejectWorkerRequest,
  WorkerError,
} from "../../../../server/dispatch.ts";
import type { HeartbeatResponse } from "@apex/protocol/dispatch";

/**
 * Worker API: report the worker and its sandboxes every 5 s. The response
 * names sandboxes to destroy because their run ended or the attempt is stale.
 *
 * 401: wrong worker token. 403: the backend refuses unsandboxed workers.
 * 409: another process took this worker id over.
 */
export async function POST(request: Request) {
  const denied = rejectWorkerRequest(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const report = parseHeartbeat(body);
  if (!report) {
    return Response.json(
      {
        error:
          "Body must be { workerId, instanceId, provider, isolation, slots, sandboxes, images?, metrics? }.",
      },
      { status: 400 }
    );
  }

  try {
    const result = await heartbeat(report);
    return Response.json(result satisfies HeartbeatResponse);
  } catch (err) {
    if (err instanceof WorkerError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
