import type { ModelUsageList } from "@apex/protocol/model-usage";

import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { userModelUsage } from "../../../../server/model-usage-store.ts";

/**
 * How much of their plan's limits the signed-in account's model providers have
 * used, read with their own model secrets. Usage
 * limits belong to the account, so no workspace is needed. Answers are cached
 * for a few minutes; `?refresh=1` asks again unless the last answer is very
 * recent.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const refresh = new URL(request.url).searchParams.get("refresh") === "1";
  return Response.json((await userModelUsage(user.id, { refresh })) satisfies ModelUsageList, {
    headers: { "Cache-Control": "no-store" },
  });
});
