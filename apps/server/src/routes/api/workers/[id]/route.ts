import type { RemoveWorkerResponse } from "@apex/protocol/workers";

import type { RouteContext } from "../../../../http/route.ts";
import { requireServerAdmin, withApi } from "../../../../server/auth-guard.ts";
import { isLocalMode } from "../../../../server/config.ts";
import { removeWorker } from "../../../../server/workers-store.ts";
import { WorkerError } from "../../../../server/worker-token.ts";

/** Remove an external worker: revokes its token and settles its runs. Server admins only. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/workers/[id]">) => {
  if (isLocalMode()) return Response.json({ error: "Not found" }, { status: 404 });
  await requireServerAdmin();
  try {
    return Response.json((await removeWorker((await ctx.params).id)) satisfies RemoveWorkerResponse);
  } catch (error) {
    if (error instanceof WorkerError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
});
