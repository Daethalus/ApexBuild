import type {
  DeleteServerUserResponse,
  UpdateServerUserResponse,
} from "../../../../lib/auth/types.ts";
import { requireServerAdmin, withApi } from "../../../../server/auth-guard.ts";
import {
  deleteServerUser,
  ServerUserError,
  updateServerAdmin,
} from "../../../../server/users-store.ts";
import type { RouteContext } from "../../../../http/route.ts";

/** Make an account a server admin, or take that away. Server admins only. */
export const PATCH = withApi(async (
  request: Request,
  ctx: RouteContext<"/api/users/[userId]">
) => {
  await requireServerAdmin();
  const { userId } = await ctx.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  try {
    return Response.json({
      user: await updateServerAdmin(userId, body),
    } satisfies UpdateServerUserResponse);
  } catch (error) {
    if (error instanceof ServerUserError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});

/**
 * Delete an account. Server admins only; nobody deletes their own account, and
 * the last server admin stays. The response says which workspaces went with
 * the account and which got another member as admin.
 */
export const DELETE = withApi(async (
  _request: Request,
  ctx: RouteContext<"/api/users/[userId]">
) => {
  const actor = await requireServerAdmin();
  const { userId } = await ctx.params;
  try {
    return Response.json(
      (await deleteServerUser(actor.id, userId)) satisfies DeleteServerUserResponse
    );
  } catch (error) {
    if (error instanceof ServerUserError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
