import type { OverviewResponse } from "@apex/protocol/director";

import { requireUser, withApi } from "../../../server/auth-guard.ts";
import { getPlatformOverview } from "../../../server/overview-store.ts";

/**
 * The account landing page's dashboard: aggregates for every workspace the
 * signed-in user belongs to. The caller's own sessions and inbox are the only
 * per-person rows, with the sessions a worker runs that they may open;
 * everything else is workspace-level aggregate.
 */
export const GET = withApi(async () => {
  const user = await requireUser();
  return Response.json({
    overview: await getPlatformOverview(user.id, user.serverAdmin),
  } satisfies OverviewResponse);
});
