import type { RouteContext } from "../../../../../../http/route.ts";
import { workerRoute } from "../../../../../../server/worker-http.ts";
import { appendImageLog } from "../../../../../../server/worker-images.ts";
import { parseImageLogChunk } from "../../../../../../server/worker-report.ts";

/**
 * Worker API: the next piece of the log of an image it pulls or builds. `seq` 1
 * starts a new log, a repeated one is dropped. 204 also for an image that is no
 * longer wanted.
 *
 * 401: wrong or revoked worker token. 409: another process with the token
 * took over.
 */
export const POST = (request: Request, ctx: RouteContext<"/api/worker/images/[id]/log">) =>
  workerRoute(request, parseImageLogChunk, "{ instanceId, seq, text }", async (worker, { instanceId, seq, text }) => {
    await appendImageLog({ ...worker, instanceId }, (await ctx.params).id, seq, text);
    return new Response(null, { status: 204 });
  });
