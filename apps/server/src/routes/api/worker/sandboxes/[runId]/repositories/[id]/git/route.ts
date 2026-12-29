import type { GitAccessResponse } from "@apex/protocol/git";

import type { RouteContext } from "../../../../../../../../http/route.ts";
import { parseIdentity } from "../../../../../../../../server/dispatch.ts";
import { copyGitAccess } from "../../../../../../../../server/repository-copies.ts";
import { workerRoute } from "../../../../../../../../server/worker-http.ts";

/**
 * Worker API: read access to a repository for the worker's copy of it, on
 * behalf of the person of a run the worker has now. A refusal is a 200 with
 * `ok: false`: the copy then stays as it is.
 *
 * 401: wrong or revoked worker token. 409: another process with the token
 * took over.
 */
export const POST = (request: Request, ctx: RouteContext<"/api/worker/sandboxes/[runId]/repositories/[id]/git">) =>
  workerRoute(request, parseIdentity, "{ instanceId }", async (worker, { instanceId }) => {
    const { runId, id } = await ctx.params;
    return Response.json((await copyGitAccess({ ...worker, instanceId }, runId, id)) satisfies GitAccessResponse, {
      headers: { "Cache-Control": "no-store" },
    });
  });
