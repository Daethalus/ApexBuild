// The platform tools as Codex sees them. Codex has no in-process tools, so
// the runtimes' `AgentTool`s are exposed over MCP: a small stdio server the
// runner writes into CODEX_HOME (Codex starts it) forwards every call to an
// HTTP listener in this process, which runs the tool with the run's signal.
// Nothing but the tool's own answer crosses the bridge.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { AgentTool } from "@apex/agent";

/** Longest request body accepted from the bridge. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

export type PlatformBridge = {
  bridgeFile: string;
  toolsFile: string;
  /** Where the bridge posts a call. */
  url: string;
  close(): Promise<void>;
};

/**
 * Start the listener and write the MCP server for `tools`. Undefined when
 * there are no platform tools: Codex then runs without an `apex` MCP server.
 */
export async function platformBridge(
  tools: AgentTool[],
  signal: AbortSignal,
  dir: string
): Promise<PlatformBridge | undefined> {
  if (!tools.length) return undefined;
  const token = randomBytes(16).toString("hex");
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method !== "POST" || request.url !== `/${token}/call`) {
      send(404, { error: "Not found" });
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        send(413, { error: "The call is too large." });
        request.destroy();
      }
    });
    request.on("end", () => {
      void (async () => {
        let call: { name?: unknown; arguments?: unknown };
        try {
          call = JSON.parse(body) as typeof call;
        } catch {
          send(400, { error: "Invalid JSON body" });
          return;
        }
        const tool = typeof call.name === "string" ? byName.get(call.name) : undefined;
        if (!tool) {
          send(404, { error: `No platform tool named ${String(call.name)}.` });
          return;
        }
        const input =
          call.arguments !== null && typeof call.arguments === "object" && !Array.isArray(call.arguments)
            ? (call.arguments as Record<string, unknown>)
            : {};
        try {
          const result = await tool.execute(input, signal);
          send(200, { text: result.text, isError: result.isError });
        } catch (err) {
          send(200, { text: err instanceof Error ? err.message : String(err), isError: true });
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  const toolsFile = path.join(dir, "platform-tools.json");
  const bridgeFile = path.join(dir, "platform-mcp.mjs");
  await writeFile(
    toolsFile,
    JSON.stringify({
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    }),
    "utf8"
  );
  await writeFile(bridgeFile, BRIDGE_SCRIPT, "utf8");

  return {
    bridgeFile,
    toolsFile,
    url: `http://127.0.0.1:${port}/${token}/call`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/**
 * The MCP stdio server Codex starts. It speaks just enough MCP for Codex's
 * client: initialize, tools/list, tools/call and ping. Each call is posted to
 * the runner's listener, which owns the tools and the run's abort signal.
 */
const BRIDGE_SCRIPT = `// Written by ApexBuild. A bridge from Codex's MCP client to the runner's platform tools.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const tools = JSON.parse(readFileSync(process.env.APEX_MCP_TOOLS, "utf8")).tools;
const callUrl = process.env.APEX_MCP_URL;
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

function callTool(name, args) {
  return fetch(callUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, arguments: args }),
  }).then(
    async (response) => {
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error ?? "The runner refused the call (" + response.status + ").");
      return body;
    },
    (err) => {
      throw new Error("Could not reach the runner: " + err.message);
    }
  );
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        // Echo what the client asked for: this server needs no version-specific features.
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "apex", version: "1.0.0" },
      },
    });
  } else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
        })),
      },
    });
  } else if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    try {
      const result = await callTool(name, args);
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(result?.text ?? "") }],
          isError: Boolean(result?.isError),
        },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: String(err?.message ?? err) }], isError: true },
      });
    }
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (method === "resources/list") {
    send({ jsonrpc: "2.0", id, result: { resources: [] } });
  } else if (method === "resources/templates/list") {
    send({ jsonrpc: "2.0", id, result: { resourceTemplates: [] } });
  } else if (method === "prompts/list") {
    send({ jsonrpc: "2.0", id, result: { prompts: [] } });
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not supported: " + method } });
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  for (const item of Array.isArray(message) ? message : [message]) {
    // Notifications (no id) need no answer.
    if (item && typeof item === "object" && item.id !== undefined) void handle(item);
  }
});
`;
