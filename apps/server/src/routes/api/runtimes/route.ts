import { getRuntimes } from "../../../server/runtimes.ts";
import { requireUser, withApi } from "../../../server/auth-guard.ts";
import type { RuntimesResponse } from "@apex/protocol/agents";

/** Agent runtimes workers can host, with the models each currently offers the signed-in user. */
export const GET = withApi(async () => {
  // Any signed-in user may read the catalog; it is not workspace data. The
  // models at their own endpoints are in it, and nobody else's.
  const user = await requireUser();
  return Response.json({ runtimes: await getRuntimes(user.id) } satisfies RuntimesResponse);
});
