import type { PairingCode } from "@apex/protocol/remote-access";

import { ApiError, requireThisComputer, withApi } from "../../../../server/auth-guard.ts";
import { isLocalMode } from "../../../../server/config.ts";
import { cancelPairing, startPairing } from "../../../../server/devices.ts";

async function requireOwner(): Promise<void> {
  if (!isLocalMode()) throw new ApiError("Not found", 404);
  await requireThisComputer();
}

/** Make a code to enter on another device. It is told once, and ends the one before. */
export const POST = withApi(async () => {
  await requireOwner();
  return Response.json(startPairing() satisfies PairingCode, { status: 201, headers: { "Cache-Control": "no-store" } });
});

/** The code no longer counts. */
export const DELETE = withApi(async () => {
  await requireOwner();
  cancelPairing();
  return new Response(null, { status: 204 });
});
