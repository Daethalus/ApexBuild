import { ApiResponse } from "../../../../http/response.ts";

import { AuthError, registerUser } from "../../../../server/auth-store.ts";
import { setAuthCookie } from "../../../../server/auth-cookies.ts";
import { withApi } from "../../../../server/auth-guard.ts";
import type { RegisterResponse } from "../../../../lib/auth/types.ts";

/**
 * Create an account with an email and a password and sign it in. The browser
 * then sends the user to `/onboarding` to set up a model secret, their
 * director's runtime and model, and git access.
 * When sign-up is closed (APEX_ALLOW_REGISTRATION=0) it needs a live `invite`
 * token, unless this is the server's first account; otherwise 403.
 */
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
    const { user, token, expiresAt } = await registerUser({
      email: input.email,
      password: input.password,
      name: input.name,
      invite: input.invite,
    });
    const response = ApiResponse.json({ user } satisfies RegisterResponse, { status: 201 });
    setAuthCookie(response, token, expiresAt);
    return response;
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
});
