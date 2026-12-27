import type { OrganizationMemberResponse } from "../../../../../../lib/organizations/types.ts";
import type { RouteContext } from "../../../../../../http/route.ts";
import { jsonBody, requireOrganizationAdmin, withApi } from "../../../../../../server/auth-guard.ts";
import {
  removeOrganizationMember,
  updateOrganizationMemberRole,
} from "../../../../../../server/organizations-store.ts";

type Context = RouteContext<"/api/organizations/[organization]/members/[userId]">;

/** Change a member's role in all its workspaces. Admins only; the last admin can't be demoted. */
export const PATCH = withApi(async (request: Request, ctx: Context) => {
  const { organization: id, userId } = await ctx.params;
  const { organization } = await requireOrganizationAdmin(id);
  const member = await updateOrganizationMemberRole(
    organization.id,
    userId,
    await jsonBody(request)
  );
  return Response.json({ member } satisfies OrganizationMemberResponse);
});

/** Remove a member from all its workspaces. Admins only; the last admin can't be removed. */
export const DELETE = withApi(async (_request: Request, ctx: Context) => {
  const { organization: id, userId } = await ctx.params;
  const { organization } = await requireOrganizationAdmin(id);
  return (await removeOrganizationMember(organization.id, userId))
    ? new Response(null, { status: 204 })
    : Response.json({ error: "Member not found" }, { status: 404 });
});
