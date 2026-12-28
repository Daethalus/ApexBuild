import type { ClaimResponse } from "@apex/protocol/dispatch";

import { claimRuns, parseClaimRequest } from "../../../../server/dispatch.ts";
import { workerRoute } from "../../../../server/worker-http.ts";

/**
 * Worker API: claim queued runs. Long-polls for up to `CLAIM_WAIT_MS` when
 * nothing is queued. Every claim creates a fresh run token for the runner.
 *
 * 401: wrong or revoked worker token. 409: another process with the token
 * took over. 503: the server is stopping.
 */
export const POST = (request: Request) =>
  workerRoute(
    request,
    parseClaimRequest,
    "{ instanceId, slots: 1–32, provider, isolation: none|container|vm }",
    async (worker, { instanceId, ...claim }) =>
      Response.json(
        (await claimRuns({ ...worker, instanceId }, claim, request.signal)) satisfies ClaimResponse
      )
  );
