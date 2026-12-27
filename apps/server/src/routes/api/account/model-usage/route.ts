import { type ModelUsageList, USAGE_PROVIDERS } from "@apex/protocol/model-usage";

import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import { userModelUsage } from "../../../../server/model-usage-store.ts";

/**
 * How much of their plan's limits the signed-in account's model providers have
 * used: read with their own model secrets, or in `local` mode without one with
 * the computer's own sign-in. Usage limits belong to the account, so no
 * workspace is needed. Answers are cached for a few minutes; `?refresh=1` asks
 * again unless the last answer is very recent. `?provider=` answers for one
 * provider, so a page can show each as soon as it is there.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const query = new URL(request.url).searchParams;
  const refresh = query.get("refresh") === "1";
  const provider = USAGE_PROVIDERS.find((id) => id === query.get("provider"));
  if (query.has("provider") && !provider) return Response.json({ error: "Unknown provider." }, { status: 400 });
  return Response.json((await userModelUsage(user.id, { refresh, provider })) satisfies ModelUsageList, {
    headers: { "Cache-Control": "no-store" },
  });
});
