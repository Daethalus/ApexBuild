import type { RemoteAccess } from "@apex/protocol/remote-access";

import { ApiError, jsonBody, requireThisComputer, withApi } from "../../../server/auth-guard.ts";
import { isLocalMode } from "../../../server/config.ts";
import { listDevices, pairingState } from "../../../server/devices.ts";
import { changeRemoteAccess, remoteAccessSettings, remoteAddresses } from "../../../server/remote-access.ts";

/** Whether other devices may connect to the desktop app, where, and which are paired (docs/architecture.md §5.9). */
async function answer(userId: string): Promise<Response> {
  const [addresses, devices] = await Promise.all([remoteAddresses(), listDevices(userId)]);
  const body: RemoteAccess = { settings: remoteAccessSettings(), addresses, pairing: pairingState(), devices };
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}

/** The computer's own browser session, in `local` mode. */
async function requireOwner(): Promise<string> {
  if (!isLocalMode()) throw new ApiError("Not found", 404);
  return (await requireThisComputer()).id;
}

export const GET = withApi(async () => answer(await requireOwner()));

/** Change it: a part of `RemoteAccessSettings`. */
export const PATCH = withApi(async (request: Request) => {
  const userId = await requireOwner();
  await changeRemoteAccess(await jsonBody(request));
  return answer(userId);
});
