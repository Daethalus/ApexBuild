import type { CreateWorkerResponse, WorkersResponse } from "@apex/protocol/workers";

import { ApiError, requireBrowserUser, requireServerAdmin, withApi } from "../../../server/auth-guard.ts";
import { isLocalMode } from "../../../server/config.ts";
import { isUuid } from "../../../server/db/index.ts";
import { createWorker, listWorkers } from "../../../server/workers-store.ts";
import { WorkerError } from "../../../server/worker-token.ts";

const notFound = () => Response.json({ error: "Not found" }, { status: 404 });

/** The server's workers. Server admins only; `local` mode has no such page. */
export const GET = withApi(async () => {
  if (isLocalMode()) return notFound();
  await requireServerAdmin();
  return Response.json((await listWorkers()) satisfies WorkersResponse);
});

/**
 * Add an external worker; the answer has its token, once. Only from the
 * browser: a worker gets the model secrets of the runs it takes, so a leaked
 * API key of an admin must not be enough to add one.
 */
export const POST = withApi(async (request: Request) => {
  if (isLocalMode()) return notFound();
  const user = await requireBrowserUser();
  if (!user.serverAdmin) throw new ApiError("Only server admins can do that", 403);
  const body = (await request.json().catch(() => null)) as { name?: unknown; organizationId?: unknown } | null;
  const organizationId = body?.organizationId ?? null;
  if (organizationId !== null && !isUuid(organizationId)) {
    throw new ApiError("organizationId must be an organization's id, or null for a public worker.", 400);
  }
  try {
    const created = await createWorker(body?.name, organizationId);
    return Response.json(created satisfies CreateWorkerResponse, {
      status: 201,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof WorkerError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
});
