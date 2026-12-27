import { getRuntimes } from "../../../server/runtimes.ts";
import { requireUser, withApi } from "../../../server/auth-guard.ts";
import type { RuntimesResponse } from "@apex/protocol/agents";

/** Agent runtimes workers can host, with the models each currently offers. */
export const GET = withApi(async () => {
  // Any signed-in user may read the catalog; it is not workspace data.
  await requireUser();
  return Response.json({ runtimes: await getRuntimes() } satisfies RuntimesResponse);
});
