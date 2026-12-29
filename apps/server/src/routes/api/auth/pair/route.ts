import { ApiResponse } from "../../../../http/response.ts";

import { setAuthCookie } from "../../../../server/auth-cookies.ts";
import { jsonBody, withApi } from "../../../../server/auth-guard.ts";
import { isLocalMode } from "../../../../server/config.ts";
import { pairDevice } from "../../../../server/devices.ts";
import type { PairResponse } from "../../../../lib/auth/types.ts";

/**
 * Pair a device with the desktop app: `{ code }`, as the computer shows it, signs
 * this browser in as the owner (docs/architecture.md §5.9). `local` mode only.
 */
export const POST = withApi(async (request: Request) => {
  if (!isLocalMode()) return Response.json({ error: "Not found" }, { status: 404 });
  const body = (await jsonBody(request)) as { code?: unknown } | null;
  const { user, token, expiresAt } = await pairDevice(body?.code, request.headers.get("user-agent"));
  const response = ApiResponse.json({ user } satisfies PairResponse, { headers: { "Cache-Control": "no-store" } });
  setAuthCookie(response, token, expiresAt);
  return response;
});
