import type { OrganizationUsersResponse } from "../../../../../lib/organizations/types.ts";
import type { RouteContext } from "../../../../../http/route.ts";
import { requireOrganizationAdmin, withApi } from "../../../../../server/auth-guard.ts";
import { searchOrganizationUsers } from "../../../../../server/organizations-store.ts";

/**
 * Search the server's accounts for people who can be added to the
 * organization. Its admins only; accounts already in it are left out.
 */
export const GET = withApi(async (
  request: Request,
  ctx: RouteContext<"/api/organizations/[organization]/users">
) => {
  const { organization } = await requireOrganizationAdmin((await ctx.params).organization);
  const query = new URL(request.url).searchParams.get("query") ?? "";
  const users = await searchOrganizationUsers(organization.id, query);
  return Response.json({ users } satisfies OrganizationUsersResponse);
});
