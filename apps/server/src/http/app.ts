// The HTTP side of the server: the route modules of `src/routes` mounted on
// Hono, the checks every request goes through first, the MCP endpoint and the
// web app's files.
import type { IncomingMessage } from "node:http";

import { type Context, Hono } from "hono";
import { compress } from "hono/compress";

import { API_HEADER, API_HEADER_VALUE, isProtocolSupported, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, protocolVersionOf } from "@apex/protocol/version";

import { checkCrossSite } from "../lib/cross-site.ts";
import { handleMcp, isMcpPath } from "../mcp.ts";
import { routes } from "../routes/index.ts";
import { isLocalMode, publicUrl } from "../server/config.ts";
import { remoteAccessOn, remoteAccessSettings, trackRemoteConnection } from "../server/remote-access.ts";
import { withRequest } from "./context.ts";
import { type Method, METHODS, type RouteModule } from "./route.ts";
import { serveWebApp } from "./static.ts";

export type AppOptions = {
  /** The port people reach the server on, for the `Host` check of `local` mode. */
  port: () => number;
  /** The web app's files; null serves the API only. */
  webDirectory: string | null;
};

/** What the listener says about a request: `remote` for one that is there for other devices. */
export type AppEnv = { Bindings: { incoming?: IncomingMessage; remote?: boolean } };

const isUnder = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

/** The runner and worker APIs. Their clients are ours, not browsers. */
const isAgentApi = (pathname: string) => isUnder(pathname, "/api/runner") || isUnder(pathname, "/api/worker");

/** The name `tailscale serve` gives this computer in its tailnet. */
const TAILNET_NAME = /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(:\d+)?$/;

/**
 * Who asks a `local` server: this computer, another device (docs/architecture.md
 * §5.9), or null for nobody it answers.
 *
 * On its own address it answers only under its loopback names: a page whose
 * domain resolves to 127.0.0.1 (DNS rebinding) would otherwise be same-origin
 * with it. The listeners for other devices take any name: the computer has
 * several there, and such a page has no device's cookie.
 */
function callerOf(request: Request, port: number, remote: boolean): "computer" | "device" | null {
  if (!isLocalMode()) return "computer";
  if (remote) return "device";
  const host = request.headers.get("host")?.toLowerCase() ?? "";
  // `tailscale serve` on this computer passes on what comes from the tailnet.
  // Another proxy may ask for a loopback name.
  const forwarded = request.headers.has("x-forwarded-for") || request.headers.has("x-forwarded-host");
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) {
    if (!forwarded) return "computer";
    return remoteAccessOn() ? "device" : null;
  }
  const { enabled, tailscale } = remoteAccessSettings();
  return enabled && tailscale && TAILNET_NAME.test(host) ? "device" : null;
}

/** What there is for this computer only: the automatic sign-in, and the runs' own APIs. */
const isForComputer = (pathname: string) => isAgentApi(pathname) || isUnder(pathname, "/api/auth/local");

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

/**
 * Compresses what the web app loads: its own files and the API's JSON. A long
 * session is megabytes of it. Not event streams, which must not wait for a
 * block to fill, nor users' files, whose size a download shows.
 */
const compressed = compress({
  encoding: "gzip",
  contentTypeFilter: /^(?:application\/(?:json|manifest\+json)|text\/(?:html|css|javascript)|image\/svg\+xml)\b/,
});
const isCompressible = (pathname: string) => !isAgentApi(pathname) && !isUnder(pathname, "/api/files");

/** The methods `module` answers. */
function allowedMethods(module: RouteModule): string {
  const allowed: Method[] = METHODS.filter((method) => module[method]);
  if (module.GET && !module.HEAD) allowed.push("HEAD");
  if (!module.OPTIONS) allowed.push("OPTIONS");
  return allowed.join(", ");
}

async function callRoute(module: RouteModule, c: Context<AppEnv>): Promise<Response> {
  const request = c.req.raw;
  const method = request.method as Method;
  const handler = module[method] ?? (method === "HEAD" ? module.GET : undefined);
  if (handler) return handler(request, { params: Promise.resolve(c.req.param()) });
  const headers = { Allow: allowedMethods(module) };
  if (method === "OPTIONS") return new Response(null, { status: 204, headers });
  return Response.json({ error: "Method not allowed" }, { status: 405, headers });
}

export function createApp(options: AppOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use(async (c, next) => {
    const request = c.req.raw;
    const { pathname } = new URL(request.url);
    const caller = callerOf(request, options.port(), c.env?.remote === true);
    const fromDevice = caller === "device";
    if (fromDevice && c.env?.incoming) trackRemoteConnection(c.env.incoming.socket);
    let refusal: Response | null;
    if (!caller) refusal = Response.json({ error: "This server only answers on this computer." }, { status: 403 });
    else if (fromDevice && isForComputer(pathname)) refusal = Response.json({ error: "Not found" }, { status: 404 });
    else refusal = isAgentApi(pathname) ? protocolRefusal(request) : crossSiteRefusal(request, pathname);
    if (refusal) c.res = refusal;
    else await withRequest(request, next, fromDevice);
    void discardBody(request);
    const response = withHeaders(c.res, pathname);
    if (response !== c.res) {
      // Hono merges the old headers into a replaced response; start clean.
      c.res = undefined;
      c.res = response;
    }
    // Within the computer there is no network to save.
    if ((fromDevice || !isLocalMode()) && isCompressible(pathname)) await compressed(c, async () => {});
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
