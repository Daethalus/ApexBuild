import { withApi } from "../../../../../server/auth-guard.ts";
import { registrationInvitePreview } from "../../../../../server/registration-invites-store.ts";

/** What the page of an invite link shows: `{ preview }`, null for a dead link. Public. */
export const GET = withApi(async (request: Request) => {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  return Response.json(
    { preview: await registrationInvitePreview(token) },
    { headers: { "Cache-Control": "no-store" } }
  );
});
