import type { ModelUsageList } from "@apex/protocol/model-usage";

import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { userModelUsage } from "../../../../server/model-usage-store.ts";

/** A browser has few connections to a server, so this one mustn't be held for long. */
const PARTIAL_WAIT_MS = 1_000;

/**
 * How much of their plan's limits the signed-in account's model providers have
 * used: read with their own model secrets, or in `local` mode without one with
 * the computer's own sign-in. Usage limits belong to the account, so no
 * workspace is needed. Answers are cached for a few minutes; `?refresh=1` asks
 * again unless the last answer is very recent. `?partial=1` waits only a moment
 * and leaves out the providers still being read, for a page that shows each as
 * soon as it is there and asks again for the rest.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const query = new URL(request.url).searchParams;
  const refresh = query.get("refresh") === "1";
  const waitMs = query.get("partial") === "1" ? PARTIAL_WAIT_MS : undefined;
  return Response.json((await userModelUsage(user.id, { refresh, waitMs })) satisfies ModelUsageList, {
    headers: { "Cache-Control": "no-store" },
  });
});
