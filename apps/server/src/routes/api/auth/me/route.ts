import { requireUser, withApi } from "../../../../server/auth-guard.ts";
import type { AuthMeResponse } from "../../../../lib/auth/types.ts";

/** The signed-in user. 401 when the cookie is missing, stale or revoked. */
export const GET = withApi(async () => {
  const user = await requireUser();
  return Response.json({ user } satisfies AuthMeResponse);
});
