// The server's test doubles, which are plain JavaScript.
declare module "*/fake-mcp-server.mjs" {
  export function startFakeMcpServer(options?: {
    authorize?: (request: import("node:http").IncomingMessage) => boolean;
  }): Promise<{
    url: string;
    state: { calls: { tool: string; args: Record<string, unknown> }[] };
    close(): Promise<void>;
  }>;
}
declare module "*/fake-oauth-server.mjs" {
  export function startFakeOAuthServer(): Promise<{ url: string; base: string; close(): Promise<void> }>;
}
