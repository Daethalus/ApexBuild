// Streamable HTTP as a Web handler, for the server to mount at `/mcp`: one MCP
// server per request, authenticated with the caller's bearer token: an Apex
// API key (`apex_...`), or the OAuth access token of a client the user signed
// in to Apex. Nothing about the user is stored between requests.
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { MCP_ACCESS_TOKEN_PREFIX, MCP_OAUTH_SCOPE } from "@apex/protocol/mcp-oauth";

import { ApexClient } from "./client.ts";
import { createApexServer } from "./server.ts";

export type McpHandlerOptions = {
  /**
   * The URL the API answers on, without `/api`, e.g. `http://127.0.0.1:3000`.
   * Read on every request, so a getter may know it only once the server
   * listens.
   */
  readonly baseUrl: string;
  /** Lets clients sign in with OAuth. Unset: API keys only. Read on every request. */
  readonly oauth?: {
    /** This endpoint's public URL, which clients ask tokens for, e.g. `https://apex.example.com/mcp`. */
    resource: string;
    /** The app as a browser reaches it: where people sign in. */
    issuer: string;
  };
};

/** Answers one HTTP request. Never rejects. */
export type McpHandler = (request: Request) => Promise<Response>;

/**
 * Where RFC 9728 puts an endpoint's metadata: this, then the endpoint's path.
 * The server routes both `/mcp` and this path (with anything after it) to the
 * handler.
 */
export const MCP_METADATA_PATH = "/.well-known/oauth-protected-resource";

const HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-expose-headers": "mcp-session-id, www-authenticate",
  "x-content-type-options": "nosniff",
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...HEADERS, "cache-control": "no-store", ...headers } });

/** The JSON-RPC error an HTTP-status failure answers with (the MCP spec's shape). */
const rpcError = (code: number, message: string) => ({
  jsonrpc: "2.0",
  error: { code, message },
  id: null,
});

/**
 * The 401 that starts or renews a sign-in: with OAuth on, it points clients
 * at the metadata, from which they find Apex's sign-in.
 */
function unauthorized(options: McpHandlerOptions, message: string, invalidToken = false): Response {
  const params = ['realm="apex"'];
  if (invalidToken) params.push('error="invalid_token"', 'error_description="The access token is invalid or expired"');
  if (options.oauth) {
    const { origin, pathname } = new URL(options.oauth.resource);
    const path = pathname === "/" ? "" : pathname;
    params.push(`resource_metadata="${origin}${MCP_METADATA_PATH}${path}"`, `scope="${MCP_OAUTH_SCOPE}"`);
  }
  return json(401, rpcError(-32001, message), { "www-authenticate": `Bearer ${params.join(", ")}` });
}

/** The MCP endpoint, and its OAuth metadata, as one `Request` → `Response` function. */
export function createMcpHandler(options: McpHandlerOptions): McpHandler {
  return async (request) => {
    try {
      return await handle(request, options);
    } catch (error) {
      console.error("apex mcp http error:", error);
      return json(500, rpcError(-32603, "Internal server error"));
    }
  };
}

async function handle(request: Request, options: McpHandlerOptions): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: HEADERS });

  const { pathname } = new URL(request.url);
  if (pathname === MCP_METADATA_PATH || pathname.startsWith(`${MCP_METADATA_PATH}/`)) {
    if (!options.oauth) return json(404, { error: "OAuth sign-in is off." });
    // The path after it is the public URL's, which a proxy may have rewritten
    // on the way here; there is only one endpoint, so it isn't compared.
    return json(200, {
      resource: options.oauth.resource,
      authorization_servers: [options.oauth.issuer],
      scopes_supported: [MCP_OAUTH_SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "ApexBuild",
    });
  }

  const token = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) {
    return unauthorized(
      options,
      "Missing API key. Send `Authorization: Bearer <key>` with a key from Settings → API keys in Apex" +
        (options.oauth ? ", or sign in with OAuth." : ".")
    );
  }

  const client = new ApexClient(options.baseUrl, token);
  // An access token expires, and only an HTTP 401 makes the client refresh it:
  // a tool error would reach the model instead. A wrong API key stays a tool
  // error, which says what to do about it.
  if (token.startsWith(MCP_ACCESS_TOKEN_PREFIX)) {
    let valid: boolean;
    try {
      valid = await client.accessTokenValid();
    } catch (error) {
      // Not the token's fault: a 401 would make the client sign in again.
      console.error("apex mcp: could not check an access token:", error instanceof Error ? error.message : error);
      return json(503, rpcError(-32603, "Could not reach Apex to check the access token. Try again."));
    }
    if (!valid) {
      return unauthorized(options, "The access token is invalid or expired. Refresh it or sign in again.", true);
    }
  }

  // Stateless: there is no session to stream to (GET) or to end (DELETE).
  if (request.method !== "POST") {
    return json(405, rpcError(-32000, "Method not allowed. This endpoint is stateless: send POST."), {
      allow: "POST, OPTIONS",
    });
  }

  const mcp = createApexServer(client);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // Each request is answered with one JSON body. Tool results here are
    // request/response, and JSON survives proxies that buffer SSE.
    enableJsonResponse: true,
  });
  transport.onerror = (error) => console.error("apex mcp transport error:", error);
  await mcp.connect(transport);
  // Closing cancels the tool call in progress when the client hangs up, and
  // then nothing answers the request any more: this does.
  const { promise: gone, resolve } = Promise.withResolvers<Response>();
  const onAbort = () => resolve(new Response(null, { status: 499 }));
  request.signal.addEventListener("abort", onAbort, { once: true });
  if (request.signal.aborted) onAbort();
  try {
    const response = await Promise.race([transport.handleRequest(request), gone]);
    for (const [name, value] of Object.entries(HEADERS)) response.headers.set(name, value);
    return response;
  } finally {
    request.signal.removeEventListener("abort", onAbort);
    await mcp.close().catch(() => {});
  }
}
