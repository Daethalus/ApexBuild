import type { WorkerInfo } from "@apex/protocol/workers";

import type { RouteContext } from "../../../../../http/route.ts";
import { ApiError, jsonBody, ONLY_AT_THE_COMPUTER, requireBrowserUser, withApi } from "../../../../../server/auth-guard.ts";
import { WorkerError } from "../../../../../server/worker-token.ts";
import { changeWorkerSettings } from "../../../../../server/workers-store.ts";

/**
 * Change a worker's settings: a `WorkerSettingsPatch`, only what changes. The
 * worker gets them within seconds, without a restart. Also in `local` mode,
 * where the built-in worker is the only one.
 *
 * Server admins, and only from the browser: an agent that has an admin's API
 * key could otherwise turn its own sandbox off. A paired device can change all but
 * one: full access to the computer is turned on at the computer.
 */
export const PATCH = withApi(async (request: Request, ctx: RouteContext<"/api/workers/[id]/settings">) => {
  const user = await requireBrowserUser();
  if (!user.serverAdmin) throw new ApiError("Only server admins can do that", 403);
  const patch = await jsonBody(request);
  if (user.viaDevice && (patch as { fullAccess?: unknown } | null)?.fullAccess === true) {
    throw new ApiError(ONLY_AT_THE_COMPUTER, 403);
  }
  try {
    return Response.json(
      (await changeWorkerSettings((await ctx.params).id, patch)) satisfies WorkerInfo
    );
  } catch (error) {
    if (error instanceof WorkerError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
});
