import type { Updates } from "@apex/protocol/updates";

import { ApiError, jsonBody, requireBrowserUser, requireServerAdmin, withApi } from "../../../server/auth-guard.ts";
import { isLocalMode } from "../../../server/config.ts";
import { changeUpdateSettings } from "../../../server/updates-store.ts";
import { getUpdates } from "../../../server/updates.ts";

/** This server's and its workers' builds, and the updates to newer ones (docs/architecture.md §5.10). */
export const GET = withApi(async () => {
  // The desktop app comes with installers.
  if (isLocalMode()) throw new ApiError("Not found", 404);
  await requireServerAdmin();
  return Response.json((await getUpdates()) satisfies Updates);
});

/**
 * Change the settings: an `UpdateSettingsPatch`. Only from the browser: they say
 * where a token is sent and what restarts the server.
 */
export const PATCH = withApi(async (request: Request) => {
  if (isLocalMode()) throw new ApiError("Not found", 404);
  const user = await requireBrowserUser();
  if (!user.serverAdmin) throw new ApiError("Only server admins can do that", 403);
  await changeUpdateSettings(await jsonBody(request));
  return Response.json((await getUpdates()) satisfies Updates);
});
