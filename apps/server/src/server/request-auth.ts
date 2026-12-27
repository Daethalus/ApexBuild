// Who an API request is, for the route handlers: the browser session's user,
// or the account of the token in `Authorization: Bearer <token>`.
//
// Bearer tokens are personal API keys (Settings → API keys) and the OAuth
// access tokens of MCP clients the user connected: a request
// with one has exactly what its user has in the app. Pages never use this
// module, so a token can't open a browser page; and the account's own security
// routes use `requireBrowserUser`, so a token can't change the password, mint
// new keys or connect another app.
import { headers } from "next/headers";

import type { AuthUser } from "../lib/auth/types.ts";

import { apiKeyUser } from "./api-keys-store.ts";
import { getAuthUser } from "./auth-store.ts";
import { accessTokenUser } from "./mcp-oauth-store.ts";

/** The bearer token of this request, if it has one. */
export async function bearerToken(): Promise<string | null> {
  let value: string | null = null;
  try {
    value = (await headers()).get("authorization");
  } catch {
    // No request scope (e.g. a build-time render): there is no header to read.
    return null;
  }
  if (!value) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(value);
  return match ? match[1] : null;
}

/** The signed-in user of this request, by browser cookie, API key or OAuth access token. */
export async function getRequestUser(): Promise<AuthUser | null> {
  const user = await getAuthUser();
  if (user) return user;
  const token = await bearerToken();
  return token ? ((await apiKeyUser(token)) ?? (await accessTokenUser(token))) : null;
}
