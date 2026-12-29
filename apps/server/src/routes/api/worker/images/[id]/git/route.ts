import type { GitAccessResponse } from "@apex/protocol/git";

import type { RouteContext } from "../../../../../../http/route.ts";
import { parseIdentity } from "../../../../../../server/dispatch.ts";
import { workerRoute } from "../../../../../../server/worker-http.ts";
import { imageGitAccess } from "../../../../../../server/worker-images.ts";

/**
 * Worker API: read access to the repository a workspace's image is built from,
 * on behalf of the person who saved it. A refusal is a 200 with `ok: false`,
 * whose `error` is for the workspace's admins: report it as the build's.
 *
 * 401: wrong or revoked worker token. 409: another process with the token
 * took over.
 */
export const POST = (request: Request, ctx: RouteContext<"/api/worker/images/[id]/git">) =>
  workerRoute(request, parseIdentity, "{ instanceId }", async (worker, { instanceId }) =>
    Response.json(
      (await imageGitAccess({ ...worker, instanceId }, (await ctx.params).id)) satisfies GitAccessResponse,
      { headers: { "Cache-Control": "no-store" } }
    )
  );
