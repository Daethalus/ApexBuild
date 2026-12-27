import type { OrganizationDetailResponse, OrganizationResponse } from "../../../../lib/organizations/types.ts";
import type { RouteContext } from "../../../../http/route.ts";
import {
  jsonBody,
  requireOrganization,
  requireOrganizationAdmin,
  withApi,
} from "../../../../server/auth-guard.ts";
import {
  deleteOrganization,
  organizationDetail,
  organizationMembership,
  renameOrganization,
} from "../../../../server/organizations-store.ts";

type Context = RouteContext<"/api/organizations/[organization]">;

/** The organization with its people, workspaces and workers, for any of its members. */
export const GET = withApi(async (_request: Request, ctx: Context) => {
  const { organization } = await requireOrganization((await ctx.params).organization);
  return Response.json((await organizationDetail(organization)) satisfies OrganizationDetailResponse);
});

/** Rename the organization. Its admins only. */
export const PATCH = withApi(async (request: Request, ctx: Context) => {
  const { user, organization } = await requireOrganizationAdmin((await ctx.params).organization);
  await renameOrganization(organization.id, await jsonBody(request));
  const renamed = await organizationMembership(user.id, organization.id);
  return renamed
    ? Response.json({ organization: renamed } satisfies OrganizationResponse)
    : Response.json({ error: "Organization not found" }, { status: 404 });
});

/** Delete an organization with no workspaces and no workers. Its admins only. */
export const DELETE = withApi(async (_request: Request, ctx: Context) => {
  const { organization } = await requireOrganizationAdmin((await ctx.params).organization);
  await deleteOrganization(organization.id);
  return new Response(null, { status: 204 });
});
