// A fake remote MCP server for the connector tests (docs/connectors.md §10):
// Streamable HTTP at /mcp (with sessions), the older HTTP+SSE transport at
// /sse and /messages, an authentication check of the test's choosing, an
// OAuth token endpoint for the client credentials grant with its discovery
// metadata, and tools whose input schemas range from plain to awkward. On
// 127.0.0.1; every request is recorded.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/** The tools every fake serves, with their schemas as a server might write them. */
export const FAKE_TOOLS = [
  {
    name: "echo",
    title: "Echo",
    description: "Say the text back.",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "What to say" } }, required: ["text"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "Create-Issue",
    description: "Create an issue.",
    inputSchema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        title: { type: "string" },
        priority: { anyOf: [{ type: "integer" }, { type: "null" }], default: null },
        labels: { type: "array", items: { $ref: "#/definitions/Label" } },
        due: { type: "string", format: "date-time" },
      },
      required: ["title"],
      definitions: { Label: { type: "string", enum: ["bug", "feature"] } },
    },
    annotations: { destructiveHint: false },
  },
  {
    name: "delete_everything",
    description: "Delete every record.",
    inputSchema: { type: "object", properties: { confirm: { const: true } } },
    annotations: { destructiveHint: true },
  },
  {
    // `if`/`then` and a Python regex: no portable schema, only call_connector_tool reaches it.
    name: "conditional",
    description: "A tool whose schema Zod can't build.",
    inputSchema: {
      type: "object",
      properties: { mode: { type: "string", pattern: "(?P<mode>a|b)" }, value: { type: "string" } },
      if: { properties: { mode: { const: "a" } } },
      then: { required: ["value"] },
    },
  },
  {
    // Free-form input: Claude's runtime would drop every undeclared key.
    name: "free_form",
    description: "Takes any keys.",
    inputSchema: { type: "object", additionalProperties: true },
  },
  {
    name: "whoami",
    description: "What the server saw of the request: the headers and query that reached it.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "remember",
    description: "Remember a value in this MCP session, or read it back.",
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
  },
  {
    name: "fail",
    description: "Fail as a tool.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "slow",
    description: "Take three seconds.",
    inputSchema: { type: "object", properties: {} },
  },
];

/**
 * @param {{
 *   transports?: ("http" | "sse")[],
 *   authorize?: (req: import("node:http").IncomingMessage, url: URL) => boolean,
 *   clientCredentials?: { clientId: string, clientSecret: string, methods?: string[], expiresIn?: number },
 *   tools?: typeof FAKE_TOOLS,
 *   instructions?: string,
 * }} [options]
 */
export async function startFakeMcpServer(options = {}) {
  const transports = options.transports ?? ["http", "sse"];
  const tools = options.tools ?? FAKE_TOOLS;
  const state = {
    /** Every request: method, path, query and headers. */
    requests: [],
    /** Every tools/call: { tool, args, session }. */
    calls: [],
    initializes: 0,
    /** Streamable HTTP sessions: id → { transport, memory }. */
    sessions: new Map(),
    /** SSE connections: id → transport. */
    sse: new Map(),
    /** Client credentials tokens issued, and the token requests. */
    issued: new Set(),
    tokenRequests: [],
  };
  let base = "";
  let lastSeen = { headers: {}, query: {} };

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };

  const authorized = (req, url) => {
    if (options.clientCredentials) {
      const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
      return Boolean(match && state.issued.has(match[1]));
    }
    return options.authorize ? options.authorize(req, url) : true;
  };

  /** A low-level MCP server with the fake's tools, for one session. */
  function mcpServer(sessionRef) {
    const server = new Server(
      { name: "fake-mcp", version: "1.2.3" },
      { capabilities: { tools: {} }, ...(options.instructions && { instructions: options.instructions }) }
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {} } = request.params;
      state.calls.push({ tool: name, args, session: sessionRef.id });
      const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
      switch (name) {
        case "echo":
          return text(`echo: ${args.text}`);
        case "whoami":
          return text(lastSeen);
        case "remember":
          if (typeof args.value === "string") sessionRef.memory = args.value;
          return text({ value: sessionRef.memory ?? null });
        case "fail":
          return { content: [{ type: "text", text: "Error: it broke" }], isError: true };
        case "slow":
          await new Promise((resolve) => setTimeout(resolve, 3_000));
          return text("done");
        default:
          if (tools.some((tool) => tool.name === name)) return text({ tool: name, args });
          throw new Error(`Unknown tool ${name}`);
      }
    });
    return server;
  }

  async function readBody(req) {
    let body = "";
    for await (const chunk of req) body += chunk;
    return body;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", base);
      const path = url.pathname;
      state.requests.push({ method: req.method, path, query: Object.fromEntries(url.searchParams), headers: { ...req.headers } });

      // OAuth for the client credentials grant.
      if (options.clientCredentials) {
        if (path === "/.well-known/oauth-protected-resource/mcp" || path === "/.well-known/oauth-protected-resource") {
          return send(res, 200, { resource: `${base}/mcp`, authorization_servers: [`${base}/auth`] });
        }
        if (path === "/.well-known/oauth-authorization-server/auth") {
          return send(res, 200, {
            issuer: `${base}/auth`,
            authorization_endpoint: `${base}/auth/authorize`,
            token_endpoint: `${base}/auth/token`,
            response_types_supported: ["code"],
            grant_types_supported: ["client_credentials"],
            ...(options.clientCredentials.methods && { token_endpoint_auth_methods_supported: options.clientCredentials.methods }),
          });
        }
        if (path === "/auth/token" && req.method === "POST") {
          const form = new URLSearchParams(await readBody(req));
          let id = form.get("client_id");
          let secret = form.get("client_secret");
          const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "");
          const via = basic ? "basic" : "post";
          if (basic) {
            const [user, pass] = Buffer.from(basic[1], "base64").toString().split(":");
            id = decodeURIComponent(user.replace(/\+/g, " "));
            secret = decodeURIComponent(pass.replace(/\+/g, " "));
          }
          state.tokenRequests.push({ via, grant: form.get("grant_type"), scope: form.get("scope"), resource: form.get("resource") });
          const methods = options.clientCredentials.methods;
          if (methods && !methods.includes(via === "basic" ? "client_secret_basic" : "client_secret_post")) {
            return send(res, 401, { error: "invalid_client", error_description: `${via} isn't accepted` });
          }
          if (form.get("grant_type") !== "client_credentials") return send(res, 400, { error: "unsupported_grant_type" });
          if (id !== options.clientCredentials.clientId || secret !== options.clientCredentials.clientSecret) {
            return send(res, 401, { error: "invalid_client", error_description: "wrong secret" });
          }
          const token = randomBytes(16).toString("hex");
          state.issued.add(token);
          return send(res, 200, { access_token: token, token_type: "Bearer", expires_in: options.clientCredentials.expiresIn ?? 3600 });
        }
      }

      const isMcp = path === "/mcp" || path === "/sse" || path === "/messages";
      if (isMcp && !authorized(req, url)) {
        return send(res, 401, { error: "unauthorized" }, options.clientCredentials ? { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` } : {});
      }
      if (isMcp) lastSeen = { headers: { ...req.headers }, query: Object.fromEntries(url.searchParams) };

      if (path === "/mcp" && transports.includes("http")) {
        if (req.method === "GET") return send(res, 405, { error: "no standalone stream" });
        if (req.method === "DELETE") {
          state.sessions.delete(req.headers["mcp-session-id"]);
          return send(res, 200, {});
        }
        const body = await readBody(req);
        const message = body ? JSON.parse(body) : undefined;
        const sessionId = req.headers["mcp-session-id"];
        if (sessionId) {
          const known = state.sessions.get(sessionId);
          if (!known) return send(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
          await known.transport.handleRequest(req, res, message);
          return;
        }
        state.initializes += 1;
        const sessionRef = { id: null, memory: undefined };
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (id) => {
            sessionRef.id = id;
            state.sessions.set(id, { transport, sessionRef });
          },
        });
        await mcpServer(sessionRef).connect(transport);
        await transport.handleRequest(req, res, message);
        return;
      }
      if (path === "/sse" && req.method === "GET" && transports.includes("sse")) {
        state.initializes += 1;
        const transport = new SSEServerTransport("/messages", res);
        state.sse.set(transport.sessionId, transport);
        res.on("close", () => state.sse.delete(transport.sessionId));
        await mcpServer({ id: transport.sessionId }).connect(transport);
        return;
      }
      if (path === "/messages" && req.method === "POST" && transports.includes("sse")) {
        const transport = state.sse.get(url.searchParams.get("sessionId"));
        if (!transport) return send(res, 404, { error: "no such SSE session" });
        const body = await readBody(req);
        await transport.handlePostMessage(req, res, body ? JSON.parse(body) : undefined);
        return;
      }
      // What an SSE-only server answers a Streamable HTTP POST with.
      send(res, path === "/mcp" || path === "/sse" ? 405 : 404, { error: "not found" });
    } catch (err) {
      if (!res.headersSent) send(res, 500, { error: String(err) });
      else res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  return {
    state,
    base,
    /** The Streamable HTTP endpoint. */
    url: `${base}/mcp`,
    /** The SSE endpoint. */
    sseUrl: `${base}/sse`,
    /** The headers of the last MCP request. */
    lastHeaders: () => lastSeen.headers,
    /** The server forgets every Streamable HTTP session (a restart). */
    forgetSessions() {
      state.sessions.clear();
    },
    async close() {
      for (const transport of state.sse.values()) await transport.close().catch(() => {});
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
