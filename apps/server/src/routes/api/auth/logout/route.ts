import { ApiResponse } from "../../../../http/response.ts";

import { authToken, deleteAuthSession } from "../../../../server/auth-store.ts";
import { clearAuthCookie } from "../../../../server/auth-cookies.ts";
import { withApi } from "../../../../server/auth-guard.ts";

/** Sign out: delete this browser's server session and its cookie. */
export const POST = withApi(async () => {
  const token = await authToken();
  if (token) await deleteAuthSession(token);
  const response = new ApiResponse(null, { status: 204 });
  clearAuthCookie(response);
  return response;
});
