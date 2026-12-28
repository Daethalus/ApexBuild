import type { OrganizationMemberResponse } from "../../../../../lib/organizations/types.ts";
import type { RouteContext } from "../../../../../http/route.ts";
import { jsonBody, requireOrganizationAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { addOrganizationMember } from "../../../../../server/organizations-store.ts";

/** Add an existing account: they can open every workspace of the organization. Its admins only. */
export const POST = withApi(async (
  request: Request,
  ctx: RouteContext<"/api/organizations/[organization]/members">
) => {
  const { organization } = await requireOrganizationAdmin((await ctx.params).organization);
  const member = await addOrganizationMember(organization.id, await jsonBody(request));
  return Response.json({ member } satisfies OrganizationMemberResponse, { status: 201 });
});
