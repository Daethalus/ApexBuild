// The MCP endpoint: `@apex/mcp` in this process. `src/http/app.ts` sends every
// request for these paths here, after the `Host` check of `local` mode. The
// endpoint authenticates its callers itself (API keys and OAuth tokens) and
// calls this server's API over HTTP with the caller's token.
import { createMcpHandler, MCP_METADATA_PATH } from "@apex/mcp";

import { mcpResource } from "./server/mcp-oauth-core.ts";
import { serverUrl } from "./start.ts";

/** `/mcp`, and the metadata that tells a client where to sign in (RFC 9728). */
export const isMcpPath = (pathname: string): boolean =>
  ["/mcp", MCP_METADATA_PATH].some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

export const handleMcp = createMcpHandler({
  get baseUrl() {
    return serverUrl();
  },
  // By the address the request came to, when there is no public URL.
  get oauth() {
    const resource = mcpResource();
    return resource ? { resource, issuer: new URL(resource).origin } : undefined;
  },
});
