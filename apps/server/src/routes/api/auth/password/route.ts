import { ApiResponse } from "../../../../http/response.ts";

import { AuthError, authToken, changePassword } from "../../../../server/auth-store.ts";
import { requireBrowserUser, withApi } from "../../../../server/auth-guard.ts";
import type { ChangePasswordResponse } from "../../../../lib/auth/types.ts";

/**
 * Change the signed-in user's password. Accounts with a password must confirm
 * the current one; OAuth-only accounts can set their first password. Other
 * browser sessions are signed out. An API key can't change the password: an
 * account's own security needs the browser session, so a leaked key can't
 * take over the account.
 */
export const POST = withApi(async (request: Request) => {
  const user = await requireBrowserUser();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  try {
    const updated = await changePassword(
      user.id,
      { currentPassword: input.currentPassword, newPassword: input.newPassword },
      await authToken()
    );
    return ApiResponse.json({ user: updated } satisfies ChangePasswordResponse);
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
