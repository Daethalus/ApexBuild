import type { Updates } from "@apex/protocol/updates";

import { ApiError, requireServerAdmin, withApi } from "../../../../server/auth-guard.ts";
import { isLocalMode } from "../../../../server/config.ts";
import { checkForUpdate, getUpdates } from "../../../../server/updates.ts";

/** Look for a newer build now. That it failed is in the answer, not its status. */
export const POST = withApi(async () => {
  if (isLocalMode()) throw new ApiError("Not found", 404);
  await requireServerAdmin();
  await checkForUpdate();
  return Response.json((await getUpdates()) satisfies Updates);
});
