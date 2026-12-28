import { createHash, timingSafeEqual } from "node:crypto";

import { ApiResponse } from "../../../../http/response.ts";
import { homePath } from "../../../../lib/auth/types.ts";
import { createAuthSession, ensureLocalOwner, userById } from "../../../../server/auth-store.ts";
import { setAuthCookie } from "../../../../server/auth-cookies.ts";
import { withApi } from "../../../../server/auth-guard.ts";
import { isLocalMode, launchToken } from "../../../../server/config.ts";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * `local` mode's automatic sign-in: the desktop app opens this with the launch
 * token it started the server with. Signs in the owner and goes to `/`, or to
 * the welcome setup until that is done.
 */
export const GET = withApi(async (request: Request) => {
  const expected = isLocalMode() ? launchToken() : null;
  if (!expected) return Response.json({ error: "Not found" }, { status: 404 });
  const token = new URL(request.url).searchParams.get("token") ?? "";
  if (!timingSafeEqual(digest(token), digest(expected))) {
    return Response.json({ error: "The launch token is missing or wrong." }, { status: 403 });
  }
  const ownerId = await ensureLocalOwner();
  const session = await createAuthSession(ownerId);
  const response = ApiResponse.redirect(homePath((await userById(ownerId))!), 302);
  response.headers.set("Cache-Control", "no-store");
  setAuthCookie(response, session.token, session.expiresAt);
  return response;
});
