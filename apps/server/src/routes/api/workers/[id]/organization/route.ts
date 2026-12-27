import type { WorkerInfo } from "@apex/protocol/workers";

import type { RouteContext } from "../../../../../http/route.ts";
import { jsonBody, requireServerAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { isLocalMode } from "../../../../../server/config.ts";
import { isUuid } from "../../../../../server/db/index.ts";
import { WorkerError } from "../../../../../server/worker-token.ts";
import { setWorkerOrganization } from "../../../../../server/workers-store.ts";

/** The body of `POST /api/workers/[id]/organization`; null makes the worker public. */
const isBody = (body: unknown): body is { organizationId: string | null } =>
  typeof body === "object" &&
  body !== null &&
  !Array.isArray(body) &&
  Object.keys(body).length === 1 &&
  ((body as { organizationId?: unknown }).organizationId === null ||
    isUuid((body as { organizationId?: unknown }).organizationId));

/**
 * Give a worker to an organization, whose work alone it takes from then on, or
 * make it public again (docs/architecture.md §5.7). Server admins only: workers
 * are the server's machines. What it already runs goes on; its next claim
 * follows the change. The response is the updated worker.
 */
export const POST = withApi(
  async (request: Request, ctx: RouteContext<"/api/workers/[id]/organization">) => {
    if (isLocalMode()) return Response.json({ error: "Not found" }, { status: 404 });
    await requireServerAdmin();
    const body = await jsonBody(request);
    if (!isBody(body)) {
      return Response.json(
        { error: "Body must be { organizationId: an organization's id, or null for a public worker }." },
        { status: 400 }
      );
    }
    try {
      const worker = await setWorkerOrganization((await ctx.params).id, body.organizationId);
      return Response.json(worker satisfies WorkerInfo);
    } catch (error) {
      if (error instanceof WorkerError) return Response.json({ error: error.message }, { status: error.status });
      throw error;
    }
  }
);
