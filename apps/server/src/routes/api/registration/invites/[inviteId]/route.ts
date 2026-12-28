import { requireServerAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { revokeRegistrationInvite } from "../../../../../server/registration-invites-store.ts";
import type { RouteContext } from "../../../../../http/route.ts";

/** Revoke a registration invite link. Server admins only. */
export const DELETE = withApi(async (
  _request: Request,
  ctx: RouteContext<"/api/registration/invites/[inviteId]">
) => {
  await requireServerAdmin();
  const { inviteId } = await ctx.params;
  return (await revokeRegistrationInvite(inviteId))
    ? new Response(null, { status: 204 })
    : Response.json({ error: "Invite link not found" }, { status: 404 });
});
