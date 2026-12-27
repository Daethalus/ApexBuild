// Where the MCP endpoint of `@apex/mcp` is mounted. `src/http/app.ts` sends
// every request for these paths here, after the `Host` check of `local` mode;
// the endpoint authenticates its callers itself (API keys and OAuth tokens).
//
// Not wired yet: the package doesn't exist on this branch. To wire it, replace
// the body of `handleMcp` with the package's HTTP handler. It needs the
// server's own address for its API calls: `serverUrl()` from `./start.ts`.

/** `/mcp`, and the metadata that tells a client where to sign in (RFC 9728). */
export const isMcpPath = (pathname: string): boolean =>
  pathname === "/mcp" ||
  pathname.startsWith("/mcp/") ||
  pathname.startsWith("/.well-known/oauth-protected-resource");

export async function handleMcp(_request: Request): Promise<Response> {
  return Response.json({ error: "The MCP endpoint isn't available in this build." }, { status: 404 });
}
