import { claimRuns, parseClaimRequest, rejectWorkerRequest, WorkerError } from "../../../../server/dispatch.ts";
import type { ClaimResponse } from "@apex/protocol/dispatch";

/**
 * Worker API: claim queued runs. Long-polls for up to `CLAIM_WAIT_MS` when
 * nothing is queued. Every claim creates a fresh run token for the runner.
 *
 * 401: wrong worker token. 403: the backend refuses unsandboxed workers.
 * 409: another process took this worker id over. 503: the backend has no
 * `APEX_WORKER_TOKEN` (production only).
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
  const claim = parseClaimRequest(body);
  if (!claim) {
    return Response.json(
      {
        error:
          "Body must be { workerId, instanceId, slots: 1–32, provider, isolation: none|container|vm }.",
      },
      { status: 400 }
    );
  }

  try {
    const result = await claimRuns(claim, request.signal);
    return Response.json(result satisfies ClaimResponse);
  } catch (err) {
    if (err instanceof WorkerError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
