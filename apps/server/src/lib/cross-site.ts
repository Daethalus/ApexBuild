// The cross-site request check of `proxy.ts`.
// Deploy previews live on sibling subdomains of ApexBuild's own domain, so
// they are *same-site* with it: the browser sends the `SameSite=Lax` session
// cookie with a preview page's `fetch("https://apex.example.com/api/…", {
// method: "POST", credentials: "include" })`, and a `text/plain` body needs
// no preflight. This refuses every unsafe API request a browser sends from
// another origin. No imports, so the unit test runs it as it is.

/** Methods that never change anything; they are never checked. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * API prefixes outside the check: the runner and worker APIs authenticate
 * with tokens, and workflow hooks are meant to be called from anywhere and
 * authenticate with their secret.
 */
const EXEMPT_PREFIXES = ["/api/runner/", "/api/worker/", "/api/hooks/"];

/**
 * The OAuth endpoints MCP clients call, some from a browser on their own site. They read no cookie. `/api/oauth/authorize`, the consent
 * page's answer, does and must stay checked, so this is no prefix.
 */
const EXEMPT_PATHS = new Set(["/api/oauth/register", "/api/oauth/token", "/api/oauth/revoke"]);

export type CrossSiteRequest = {
  method: string;
  pathname: string;
  /** Header lookup, case-insensitive (`Headers.get`). */
  header(name: string): string | null;
};

export type CrossSiteVerdict =
  | { ok: true }
  /** `site` is what to log: the `Sec-Fetch-Site` value or the foreign `Origin`. */
  | { ok: false; site: string };

/** The host part of a URL or a `Host` header, lowercase; null when unreadable. */
function hostOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value.includes("://") ? value : `http://${value}`).host.toLowerCase();
  } catch {
    return null;
  }
}

/** The first value of a list header such as `X-Forwarded-Host: a, b`. */
function firstValue(value: string | null): string | null {
  const first = value?.split(",")[0]?.trim();
  return first ? first : null;
}

/**
 * Whether `request` may go on. `publicUrl` is `APEX_PUBLIC_URL`, when set.
 *
 * - Safe methods and paths outside `/api/` (or exempt) always may.
 * - With `Sec-Fetch-Site` (every current browser): only `same-origin` and
 *   `none` (a request the user started, e.g. from the address bar).
 * - Without it, with `Origin` (older browsers; a cross-origin `POST` always
 *   carries it): the `Origin`'s host must be ApexBuild's, i.e. the host of
 *   `publicUrl` or the request's own `X-Forwarded-Host` or `Host`. Schemes
 *   aren't compared: behind a TLS-terminating proxy the app sees `http`.
 *   `Origin: null` never matches.
 * - Without either: not a browser (the CLI, the MCP server, API keys, curl).
 *
 * It applies whether or not the request carries a cookie, so a preview
 * posting the attacker's credentials to `/api/auth/login` (login CSRF) is
 * refused too.
 */
export function checkCrossSite(request: CrossSiteRequest, publicUrl?: string | null): CrossSiteVerdict {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return { ok: true };
  const path = request.pathname;
  if (path !== "/api" && !path.startsWith("/api/")) return { ok: true };
  if (EXEMPT_PATHS.has(path) || EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix))) return { ok: true };

  const site = request.header("sec-fetch-site")?.trim().toLowerCase();
  if (site) {
    return site === "same-origin" || site === "none" ? { ok: true } : { ok: false, site };
  }

  const origin = request.header("origin")?.trim();
  if (!origin) return { ok: true };
  const originHost = origin === "null" ? null : hostOf(origin);
  const own = [
    hostOf(publicUrl),
    hostOf(firstValue(request.header("x-forwarded-host"))),
    hostOf(request.header("host")),
  ].filter((host): host is string => host !== null);
  if (originHost && own.includes(originHost)) return { ok: true };
  return { ok: false, site: origin.slice(0, 200) };
}
