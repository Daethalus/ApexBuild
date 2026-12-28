import type { ApiResponse } from "../http/response.ts";
import { authCookie, secureCookies } from "../lib/auth/constants.ts";

/**
 * The attributes every ApexBuild cookie is set with. `Path=/` and no `Domain`
 * always, `Secure` when people reach the server over https: what a `__Host-`
 * name requires.
 */
export function cookieAttributes() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: secureCookies(),
    path: "/",
  };
}

/**
 * Clear one of ApexBuild's cookies, with the attributes it was set with: a
 * browser ignores any `Set-Cookie` for a `__Host-` name without `Secure`,
 * deletions included.
 */
export function clearCookie(response: ApiResponse, name: string): void {
  response.setCookie(name, "", { ...cookieAttributes(), expires: new Date(0), maxAge: 0 });
}

/** Set the session cookie on a response. */
export function setAuthCookie(response: ApiResponse, token: string, expiresAt: Date): void {
  response.setCookie(authCookie(), token, { ...cookieAttributes(), expires: expiresAt });
}

export function clearAuthCookie(response: ApiResponse): void {
  clearCookie(response, authCookie());
}
