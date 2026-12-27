import type { ServerUsersResponse } from "../../../lib/auth/types.ts";
import { requireServerAdmin, withApi } from "../../../server/auth-guard.ts";
import { listServerUsers } from "../../../server/users-store.ts";

/**
 * Everyone with an account on this server. Server admins only: the table in
 * Settings → Registration shows who can sign in and who administers the server.
 */
export const GET = withApi(async () => {
  await requireServerAdmin();
  return Response.json({ users: await listServerUsers() } satisfies ServerUsersResponse);
});
