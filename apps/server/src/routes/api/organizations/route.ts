import type { OrganizationResponse, OrganizationsResponse } from "../../../lib/organizations/types.ts";
import { jsonBody, requireUser, withApi } from "../../../server/auth-guard.ts";
import { createOrganization, listOrganizations } from "../../../server/organizations-store.ts";

/** The organizations the signed-in user is in, their own first. */
export const GET = withApi(async () => {
  const user = await requireUser();
  return Response.json({
    organizations: await listOrganizations(user.id),
  } satisfies OrganizationsResponse);
});

/** Create an organization. The creator becomes its admin. */
export const POST = withApi(async (request: Request) => {
  const user = await requireUser();
  const organization = await createOrganization(user.id, await jsonBody(request));
  return Response.json({ organization } satisfies OrganizationResponse, { status: 201 });
});
