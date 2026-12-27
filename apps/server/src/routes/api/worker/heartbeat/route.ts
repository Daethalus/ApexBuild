import type { HeartbeatResponse } from "@apex/protocol/dispatch";

import { heartbeat, parseHeartbeat } from "../../../../server/dispatch.ts";
import { workerRoute } from "../../../../server/worker-http.ts";

/**
 * Worker API: report the worker and its sandboxes every 5 s. The response
 * names sandboxes to destroy because their run ended or the attempt is stale.
 *
 * 401: wrong or revoked worker token. 409: another process with the token
 * took over.
 */
export const POST = (request: Request) =>
  workerRoute(
    request,
    parseHeartbeat,
    "{ instanceId, provider, isolation, slots, sandboxes }",
    async (worker, { instanceId, ...report }) =>
      Response.json((await heartbeat({ ...worker, instanceId }, report)) satisfies HeartbeatResponse)
  );
