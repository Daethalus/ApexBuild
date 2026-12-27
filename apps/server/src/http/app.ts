// The HTTP side of the server: the route modules of `src/routes` mounted on
// Hono, the checks every request goes through first, the MCP endpoint and the
// web app's files.
import { type Context, Hono } from "hono";

import { API_HEADER, API_HEADER_VALUE, isProtocolSupported, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, protocolVersionOf } from "@apex/protocol/version";

import { checkCrossSite } from "../lib/cross-site.ts";
import { handleMcp, isMcpPath } from "../mcp.ts";
import { routes } from "../routes/index.ts";
import { isLocalMode, publicUrl } from "../server/config.ts";
import { withRequest } from "./context.ts";
import { type Method, METHODS, type RouteModule } from "./route.ts";
import { serveWebApp } from "./static.ts";

export type AppOptions = {
  /** The port people reach the server on, for the `Host` check of `local` mode. */
  port: () => number;
  /** The web app's files; null serves the API only. */
  webDirectory: string | null;
};

const isUnder = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

/** The runner and worker APIs. Their clients are ours, not browsers. */
const isAgentApi = (pathname: string) => isUnder(pathname, "/api/runner") || isUnder(pathname, "/api/worker");

/**
 * `local` mode answers only under its own loopback names: a page whose domain
 * resolves to 127.0.0.1 (DNS rebinding) would otherwise be same-origin with it.
 */
function hostRefusal(request: Request, port: number): Response | null {
  if (!isLocalMode()) return null;
  const host = request.headers.get("host")?.toLowerCase();
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) return null;
  return Response.json({ error: "This server only answers on this computer." }, { status: 403 });
}

/** 426 for a runner or worker that speaks an older protocol than this server serves. */
function protocolRefusal(request: Request): Response | null {
  const version = protocolVersionOf(request.headers);
  if (isProtocolSupported(version)) return null;
  const error =
    version === null
      ? "Unreadable X-Apex-Protocol header."
      : `This client speaks protocol version ${version}; this server accepts ` +
        `${MIN_PROTOCOL_VERSION} to ${PROTOCOL_VERSION}. Upgrade the runner or the worker.`;
  return Response.json({ error }, { status: 426, headers: { "Cache-Control": "no-store" } });
}

/** Paths and sites already logged by `crossSiteRefusal`, so each shows up once. */
const loggedRefusals = new Set<string>();

/** 403 for an unsafe API request a browser sent from another site (`lib/cross-site.ts`). */
function crossSiteRefusal(request: Request, pathname: string): Response | null {
  const verdict = checkCrossSite(
    { method: request.method, pathname, header: (name) => request.headers.get(name) },
    publicUrl()
  );
  if (verdict.ok) return null;
  const key = `${pathname} ${verdict.site}`;
  if (!loggedRefusals.has(key) && loggedRefusals.size < 1_000) {
    loggedRefusals.add(key);
    console.warn(`[cross-site] Refused ${request.method} ${pathname} from ${verdict.site}.`);
  }
  return Response.json(
    { error: "Cross-site request refused." },
    { status: 403, headers: { "Cache-Control": "no-store" } }
  );
}

/** The largest rest of a body worth reading to keep the connection. */
const MAX_DISCARDED_BYTES = 256 * 1024 * 1024;

/**
 * Read what a route left of the request's body, e.g. an upload refused for its
 * size. Until the client has sent it all, it doesn't read the answer, and the
 * next request on the connection waits behind it.
 */
async function discardBody(request: Request): Promise<void> {
  if (request.method === "GET" || request.method === "HEAD" || request.bodyUsed) return;
  const { body } = request;
  if (!body || body.locked) return;
  let size = 0;
  try {
    // Leaving the loop cancels the body, which closes the connection.
    for await (const chunk of body) if ((size += chunk.length) > MAX_DISCARDED_BYTES) break;
  } catch {
    // The client is gone.
  }
}

/** Nothing of ApexBuild may be framed, and the agent APIs say who answered. */
function withHeaders(response: Response, pathname: string): Response {
  let out = response;
  try {
    out.headers.set("X-Frame-Options", "DENY");
  } catch {
    // `Response.redirect()` and `fetch()` answers have fixed headers.
    out = new Response(response.body, response);
    out.headers.set("X-Frame-Options", "DENY");
  }
  if (!out.headers.has("Content-Security-Policy")) {
    out.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  }
  // A runner that gets an answer without this header is talking to a proxy or
  // to something else on this port, not to the end of its run.
  if (isAgentApi(pathname)) out.headers.set(API_HEADER, API_HEADER_VALUE);
  return out;
}

/** The methods `module` answers. */
function allowedMethods(module: RouteModule): string {
  const allowed: Method[] = METHODS.filter((method) => module[method]);
  if (module.GET && !module.HEAD) allowed.push("HEAD");
  if (!module.OPTIONS) allowed.push("OPTIONS");
  return allowed.join(", ");
}

async function callRoute(module: RouteModule, c: Context): Promise<Response> {
  const request = c.req.raw;
  const method = request.method as Method;
  const handler = module[method] ?? (method === "HEAD" ? module.GET : undefined);
  if (handler) return handler(request, { params: Promise.resolve(c.req.param()) });
  const headers = { Allow: allowedMethods(module) };
  if (method === "OPTIONS") return new Response(null, { status: 204, headers });
  return Response.json({ error: "Method not allowed" }, { status: 405, headers });
}

export function createApp(options: AppOptions): Hono {
  const app = new Hono();

  app.use(async (c, next) => {
    const request = c.req.raw;
    const { pathname } = new URL(request.url);
    const refusal =
      hostRefusal(request, options.port()) ??
      (isAgentApi(pathname) ? protocolRefusal(request) : crossSiteRefusal(request, pathname));
    if (refusal) c.res = refusal;
    else await withRequest(request, next);
    void discardBody(request);
    const response = withHeaders(c.res, pathname);
    if (response !== c.res) {
      // Hono merges the old headers into a replaced response; start clean.
      c.res = undefined;
      c.res = response;
    }
  });

  for (const [path, module] of routes) app.all(path, (c) => callRoute(module, c));

  app.all("*", async (c) => {
    const request = c.req.raw;
    const { pathname } = new URL(request.url);
    if (isUnder(pathname, "/api")) return Response.json({ error: "Not found" }, { status: 404 });
    if (isMcpPath(pathname)) return handleMcp(request);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    return serveWebApp(options.webDirectory, pathname);
  });

  app.onError((error, c) => {
    console.error(`[http] ${c.req.method} ${c.req.path} failed:`, error);
    return Response.json({ error: "Something went wrong on the server." }, { status: 500 });
  });

  return app;
}
