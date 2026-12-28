import type { RouteContext } from "../../../../../http/route.ts";
import { ApiError, requireThisComputer, withApi } from "../../../../../server/auth-guard.ts";
import { isLocalMode } from "../../../../../server/config.ts";
import { removeDevice } from "../../../../../server/devices.ts";

/** Remove a paired device: it is signed out at once. */
export const DELETE = withApi(async (_request: Request, ctx: RouteContext<"/api/remote-access/devices/[id]">) => {
  if (!isLocalMode()) throw new ApiError("Not found", 404);
  const user = await requireThisComputer();
  await removeDevice(user.id, (await ctx.params).id);
  return new Response(null, { status: 204 });
});
