/**
 * Whether ApexBuild's cookies are `Secure`: when people reach the server over
 * https (`APEX_PUBLIC_URL`). Without a proxy it serves plain http, where a
 * browser would drop them.
 */
export function secureCookies(env: { APEX_PUBLIC_URL?: string } = process.env): boolean {
  return /^https:/i.test(env.APEX_PUBLIC_URL?.trim() ?? "");
}

/**
 * The name of one of ApexBuild's cookies. With `Secure` cookies it gets the
 * `__Host-` prefix: browsers then refuse it unless it is `Secure`, `Path=/`
 * and has no `Domain`, so no sibling subdomain can set or shadow it. The plain
 * name is never read as a fallback.
 */
export function cookieName(base: string, env: { APEX_PUBLIC_URL?: string } = process.env): string {
  return secureCookies(env) ? `__Host-${base}` : base;
}

// Functions, not constants: the environment may be read after this module loads.

/** The browser's sign-in session. */
export const authCookie = () => cookieName("apex-session");
/** Carries the OAuth `state` between the authorize redirect and the callback. */
export const oauthStateCookie = () => cookieName("apex-oauth-state");
/** Where to go after an OAuth sign-in, e.g. back to an invite link. */
export const oauthNextCookie = () => cookieName("apex-oauth-next");
