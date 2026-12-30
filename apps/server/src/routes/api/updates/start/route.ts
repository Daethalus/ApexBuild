import type { Updates } from "@apex/protocol/updates";

import { ApiError, requireBrowserUser, withApi } from "../../../../server/auth-guard.ts";
import { isLocalMode } from "../../../../server/config.ts";
import { getUpdates, startWorkerUpdates } from "../../../../server/updates.ts";

/** Have the workers take the server's build now, without waiting for the time of day. Only from the browser. */
export const POST = withApi(async () => {
  if (isLocalMode()) throw new ApiError("Not found", 404);
  const user = await requireBrowserUser();
  if (!user.serverAdmin) throw new ApiError("Only server admins can do that", 403);
  await startWorkerUpdates();
  return Response.json((await getUpdates()) satisfies Updates);
});
