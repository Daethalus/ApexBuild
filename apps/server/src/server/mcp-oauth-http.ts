// The HTTP side of the OAuth endpoints MCP clients call:
// OAuth's own error shape instead of the API's `{ error: message }`, and CORS
// for clients that run in a browser. None of them reads a cookie, so any
// origin may call them; the consent page's own route is not one of them.
import { connection } from "next/server";

import { McpOAuthError } from "./mcp-oauth-core.ts";

const HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store",
};

/** Answers the CORS preflight of the OAuth endpoints. */
export function oauthPreflight() {
  return new Response(null, {
    status: 204,
    headers: {
      ...HEADERS,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type, mcp-protocol-version",
      "Access-Control-Max-Age": "86400",
    },
  });
}

/** Wrap an OAuth endpoint: its result as JSON, `McpOAuthError` as RFC 6749 §5.2. */
export function oauthEndpoint(handler: (request: Request) => Promise<unknown>, status = 200) {
  return async (request: Request) => {
    // Answer at request time: these depend on the server's environment, and a
    // build has none, so a prerendered answer would say OAuth is off.
    await connection();
    try {
      return Response.json(await handler(request), { status, headers: HEADERS });
    } catch (error) {
      if (!(error instanceof McpOAuthError)) throw error;
      return Response.json(
        { error: error.code, error_description: error.message },
        { status: error.status, headers: HEADERS }
      );
    }
  };
}

/** A form-encoded body, each parameter at most once (RFC 6749 §3.2). */
export async function oauthForm(request: Request): Promise<Record<string, string | undefined>> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers.get("content-type") ?? "")) {
    throw new McpOAuthError("invalid_request", "Send the parameters as application/x-www-form-urlencoded.");
  }
  const params: Record<string, string | undefined> = Object.create(null);
  for (const [name, value] of new URLSearchParams(await request.text())) {
    if (name in params) throw new McpOAuthError("invalid_request", `${name} is there more than once.`);
    params[name] = value;
  }
  return params;
}
