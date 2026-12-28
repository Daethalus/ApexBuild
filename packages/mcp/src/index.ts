#!/usr/bin/env node
// The ApexBuild MCP server over stdio, for local clients (Claude Desktop,
// Claude Code, Cursor, …).
//
//   APEX_URL=https://apex.example.com APEX_API_KEY=apex_... node mcp/src/index.ts
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { ApexClient } from "./client.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { createApexServer } from "./server.ts";
import { SERVER_NAME, VERSION } from "./version.ts";

const HELP = `ApexBuild MCP server ${VERSION}

Usage: apex-mcp [--help] [--version]

Environment:
  APEX_URL          The Apex app's URL (required), e.g. https://apex.example.com
  APEX_API_KEY      A personal API key from Settings -> API keys (required)
  APEX_WORKSPACE    Default workspace slug or id for tool calls that omit one

Speaks MCP over stdin/stdout. Clients that speak HTTP connect to the app
itself, at <APEX_URL>/mcp.
`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${SERVER_NAME} ${VERSION}\n`);
    return;
  }
  const unknown = args.filter((arg) => arg !== "--stdio");
  if (unknown.length) {
    console.error(`Unknown argument${unknown.length === 1 ? "" : "s"}: ${unknown.join(" ")}\n`);
    process.stderr.write(HELP);
    process.exitCode = 2;
    return;
  }

  const config = loadConfig();

  const client = new ApexClient(config.baseUrl, config.apiKey);
  const server = createApexServer(client, { workspace: config.workspace });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`apex mcp ${VERSION} connected to ${config.baseUrl} (stdio)`);

  // Say who the key is, without delaying the handshake or dying when Apex is
  // briefly unreachable. stdout is the MCP stream: log to stderr only.
  void client
    .me()
    .then(({ user }) => console.error(`apex mcp: acting as ${user.name || user.email} (${user.email})`))
    .catch((error: unknown) => {
      console.error(
        `apex mcp: warning: could not verify the API key yet: ${error instanceof Error ? error.message : String(error)}`
      );
    });

  const stop = async () => {
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`apex mcp: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  console.error("apex mcp failed:", error);
  process.exitCode = 1;
});
