import type { StartUpdateRequest, Updates } from "@apex/protocol/updates";

import { ApiError, jsonBody, requireBrowserUser, withApi } from "../../../../server/auth-guard.ts";
import { isLocalMode } from "../../../../server/config.ts";
import { getUpdates, startServerUpdate, startWorkerUpdates } from "../../../../server/updates.ts";

/** Update the server to the newest build, or the workers to the server's: a `StartUpdateRequest`. Only from the browser. */
export const POST = withApi(async (request: Request) => {
  if (isLocalMode()) throw new ApiError("Not found", 404);
  const user = await requireBrowserUser();
  if (!user.serverAdmin) throw new ApiError("Only server admins can do that", 403);
  const { what } = ((await jsonBody(request)) ?? {}) as Partial<StartUpdateRequest>;
  if (what === "server") await startServerUpdate();
  else if (what === "workers") await startWorkerUpdates();
  else throw new ApiError("what must be server or workers.", 400);
  return Response.json((await getUpdates()) satisfies Updates);
});
