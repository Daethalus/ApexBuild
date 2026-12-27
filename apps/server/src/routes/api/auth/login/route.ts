import { ApiResponse } from "../../../../http/response.ts";

import { AuthError, hasWorkspace, loginUser } from "../../../../server/auth-store.ts";
import { setAuthCookie } from "../../../../server/auth-cookies.ts";
import { withApi } from "../../../../server/auth-guard.ts";
import type { LoginResponse } from "../../../../lib/auth/types.ts";

/** Sign in with email and password. */
export const POST = withApi(async (request: Request) => {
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
    const { user, token, expiresAt } = await loginUser({
      email: input.email,
      password: input.password,
    });
    const response = ApiResponse.json(
      { user, hasWorkspace: await hasWorkspace(user.id) } satisfies LoginResponse
    );
    setAuthCookie(response, token, expiresAt);
    return response;
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
