// OAuth for MCP clients: what the app (the authorization
// server) and the MCP server (the protected resource) must agree on.

/**
 * How an OAuth access token starts. Different from an API key's `apex_`, so
 * the MCP server can tell which one a request carries: a client signed in with
 * OAuth must get an HTTP 401 when its token expires, or it never refreshes it.
 */
export const MCP_ACCESS_TOKEN_PREFIX = "apexat_";

/** The one scope there is: act as the user, like a personal API key. */
export const MCP_OAUTH_SCOPE = "mcp";

/**
 * An MCP endpoint's URL in the one form both sides compare: no trailing slash,
 * and scheme, host and default port as `URL` writes them. Null when it isn't
 * an http(s) URL that can name a resource (RFC 8707: no fragment; and no
 * query or credentials here).
 */
export function normalizeMcpResource(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || /[?#]/.test(value)) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
