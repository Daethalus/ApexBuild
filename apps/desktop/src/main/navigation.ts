// Where the window may go.
//
// A server page stays on its server. The exception is a sign-in the server
// starts (GitHub, connectors): it has to happen in this window, because the
// callback needs the window's cookies (the session and the `state` cookie).
// The system browser has neither.
import { isSecureUrl, parseUrl } from "./urls.ts";

export type NavigationRequest = {
  url: string;
  /** The server this window shows; null on a bundled page. */
  serverOrigin: string | null;
  /** The window is already away in a sign-in flow. */
  inFlow: boolean;
  /** For an HTTP redirect: the URL the navigation started from. */
  redirectedFrom?: string;
};

export type Decision =
  /** The server's own page: go, and any flow is over. */
  | "app"
  /** Part of a sign-in flow: go, and stay in the window until it returns. */
  | "flow"
  /** Open in the system browser instead. */
  | "external"
  | "block";

const GITHUB_PATHS = [
  /^\/login\/oauth\/authorize$/,
  /^\/settings\/apps\/new$/,
  /^\/organizations\/[^/]+\/settings\/apps\/new$/,
  /^\/apps\/[^/]+\/installations\/new(\/.*)?$/,
];

/** An authorization request that comes back to this server, or one of GitHub's App pages. */
function startsFlow(url: URL, serverOrigin: string): boolean {
  const redirectUri = parseUrl(url.searchParams.get("redirect_uri") ?? "");
  if (redirectUri?.origin === serverOrigin) return true;
  return url.protocol === "https:" && url.host === "github.com" && GITHUB_PATHS.some((p) => p.test(url.pathname));
}

export function decideNavigation({ url, serverOrigin, inFlow, redirectedFrom }: NavigationRequest): Decision {
  const target = parseUrl(url);
  if (!serverOrigin || !target || (target.protocol !== "http:" && target.protocol !== "https:")) return "block";
  if (target.origin === serverOrigin) return "app";
  if (!isSecureUrl(target)) return inFlow ? "block" : "external";
  if (inFlow || startsFlow(target, serverOrigin)) return "flow";
  // One of the server's API routes redirected elsewhere: it started something.
  const from = redirectedFrom ? parseUrl(redirectedFrom) : null;
  if (from?.origin === serverOrigin && from.pathname.startsWith("/api/")) return "flow";
  return "external";
}
