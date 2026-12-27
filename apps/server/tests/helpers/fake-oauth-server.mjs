// A fake MCP server behind OAuth: its authorization server (RFC 9728 and RFC
// 8414 discovery, dynamic client registration or client ID metadata documents,
// PKCE S256, rotating refresh tokens, revocation) and its MCP endpoint
// (Streamable HTTP with sessions and bearer tokens), on 127.0.0.1. It approves
// every sign-in at once: the authorize endpoint redirects straight back with a
// code.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const token = () => randomBytes(24).toString("base64url");

/**
 * @param {{ approvalMode?: string, expiresIn?: number, offerResume?: boolean, cimd?: boolean }} [options]
 */
export async function startFakeOAuthServer(options = {}) {
  const state = {
    approvalMode: options.approvalMode ?? "browser",
    expiresIn: options.expiresIn ?? 3600,
    offerResume: options.offerResume ?? true,
    clients: new Map(),
    codes: new Map(),
    access: new Map(),
    refresh: new Map(),
    revoked: [],
    /** Every authorize request: { clientId, redirectUri }. */
    authorizeRequests: [],
    registrations: 0,
    refreshes: 0,
    initializes: 0,
    /** Every tools/call: { tool, args, session }. */
    calls: [],
    /** MCP sessions: id → { transport, requests: Set<string> }. */
    sessions: new Map(),
    /** Refuse refresh tokens (the grant was revoked). */
    refuseRefresh: false,
    /** Answer 503 on the token endpoint (the server is down). */
    tokenDown: false,
  };
  let base = "";

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };

  const issue = (clientId) => {
    const access = token();
    const refresh = token();
    state.access.set(access, { clientId, expiresAt: Date.now() + state.expiresIn * 1000 });
    state.refresh.set(refresh, clientId);
    return { access_token: access, token_type: "Bearer", expires_in: state.expiresIn, refresh_token: refresh, scope: "mcp offline_access" };
  };

  const bearer = (req) => {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    const grant = match && state.access.get(match[1]);
    return grant && grant.expiresAt > Date.now() ? grant : null;
  };

  /** A fresh McpServer with Executor's tools, for one MCP session. */
  function mcpServer(sessionRef) {
    const mcp = new McpServer(
      { name: "executor", version: "2.0.0-test" },
      { instructions: "Read the entry skill first: skills({app:'executor',name:'executor'})." }
    );
    const record = (tool, args) => state.calls.push({ tool, args, session: sessionRef.id });
    const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
    mcp.registerTool("skills", { description: "Read instructions that apps ship.", inputSchema: { app: z.string().optional(), name: z.string().optional() } }, async (args) => {
      record("skills", args);
      return text(args.app ? `# ${args.app}/${args.name ?? ""}\nUse tools.search.` : { skills: ["executor/executor"] });
    });
    mcp.registerTool("search", { description: "Find Executor app tools by words.", inputSchema: { query: z.string().optional(), namespace: z.string().optional(), limit: z.number().optional() } }, async (args) => {
      record("search", args);
      return text({ items: [{ path: "tools.github.issues.list", description: "List issues" }], next: null });
    });
    mcp.registerTool("describe", { description: "Read signatures.", inputSchema: { paths: z.array(z.string()) } }, async (args) => {
      record("describe", args);
      return text({ tools: args.paths.map((path) => ({ path, signature: "(input: {}) => unknown" })), missing: [] });
    });
    mcp.registerTool("call", { description: "Call tools.", inputSchema: { calls: z.array(z.object({ path: z.string(), input: z.record(z.string(), z.unknown()) })) } }, async (args) => {
      record("call", args);
      return text({ results: args.calls.map((call) => ({ path: call.path, ok: true, input: call.input })) });
    });
    mcp.registerTool("execute", { description: "Run a JavaScript program over Executor apps.", inputSchema: { code: z.string() } }, async (args) => {
      record("execute", args);
      if (args.code.includes("slow")) await new Promise((resolve) => setTimeout(resolve, 3_000));
      if (args.code.includes("throw")) return { content: [{ type: "text", text: "Error: boom" }], isError: true };
      if (args.code.includes("approve")) {
        const requestId = `apr_${randomUUID().slice(0, 8)}`;
        sessionRef.requests.add(requestId);
        return text({ status: "approval-required", requestId, approvalUrl: `${base}/approve/${requestId}` });
      }
      return text({ status: "completed", result: args.code.length });
    });
    if (state.offerResume) {
      mcp.registerTool("resume", { description: "Continue a paused request.", inputSchema: { requestId: z.string() } }, async (args) => {
        record("resume", args);
        if (!sessionRef.requests.has(args.requestId)) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "unavailable", reason: "not-found" }) }], isError: true };
        }
        return text({ status: "completed", result: "approved" });
      });
    }
    return mcp;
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
      if (path === "/.well-known/oauth-protected-resource/mcp" || path === "/.well-known/oauth-protected-resource") {
        return send(res, 200, {
          resource: `${base}/mcp`,
          authorization_servers: [`${base}/auth`],
          scopes_supported: ["mcp", "offline_access"],
          bearer_methods_supported: ["header"],
        });
      }
      if (path === "/.well-known/oauth-authorization-server/auth") {
        return send(res, 200, {
          issuer: `${base}/auth`,
          authorization_endpoint: `${base}/auth/authorize`,
          token_endpoint: `${base}/auth/token`,
          ...(options.cimd
            ? { client_id_metadata_document_supported: true }
            : { registration_endpoint: `${base}/auth/register` }),
          revocation_endpoint: `${base}/auth/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["mcp", "offline_access"],
        });
      }
      if (path === "/auth/register" && req.method === "POST") {
        const metadata = JSON.parse(await readBody(req));
        const clientId = `client_${state.clients.size + 1}`;
        state.clients.set(clientId, metadata);
        state.registrations += 1;
        return send(res, 201, { ...metadata, client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000) });
      }
      if (path === "/auth/authorize") {
        const p = url.searchParams;
        const clientId = p.get("client_id");
        const redirectUri = p.get("redirect_uri");
        state.authorizeRequests.push({ clientId, redirectUri });
        if (options.cimd) {
          // URL-based client IDs (SEP-991): the client_id is an https metadata document URL.
          if (!clientId || !/^https:\/\//.test(clientId) || !redirectUri) return send(res, 400, { error: "invalid_client" });
        } else {
          const client = state.clients.get(clientId);
          if (!client || !client.redirect_uris.includes(redirectUri)) return send(res, 400, { error: "invalid_client" });
        }
        if (p.get("code_challenge_method") !== "S256") return send(res, 400, { error: "invalid_request" });
        const code = token();
        state.codes.set(code, {
          clientId: clientId,
          challenge: p.get("code_challenge"),
          redirectUri: p.get("redirect_uri"),
          resource: p.get("resource"),
          scope: p.get("scope"),
        });
        const back = new URL(p.get("redirect_uri"));
        back.searchParams.set("code", code);
        back.searchParams.set("state", p.get("state") ?? "");
        res.writeHead(302, { location: back.href }).end();
        return;
      }
      if (path === "/auth/token" && req.method === "POST") {
        if (state.tokenDown) return send(res, 503, { error: "temporarily_unavailable" });
        const form = new URLSearchParams(await readBody(req));
        if (form.get("grant_type") === "authorization_code") {
          const grant = state.codes.get(form.get("code"));
          state.codes.delete(form.get("code"));
          const verifier = form.get("code_verifier") ?? "";
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get("redirect_uri") || grant.clientId !== form.get("client_id")) {
            return send(res, 400, { error: "invalid_grant", error_description: "bad code" });
          }
          return send(res, 200, issue(grant.clientId));
        }
        if (form.get("grant_type") === "refresh_token") {
          const clientId = state.refresh.get(form.get("refresh_token"));
          if (state.refuseRefresh || !clientId) return send(res, 400, { error: "invalid_grant", error_description: "refresh token revoked" });
          // Rotation: the old refresh token is spent.
          state.refresh.delete(form.get("refresh_token"));
          state.refreshes += 1;
          return send(res, 200, issue(clientId));
        }
        return send(res, 400, { error: "unsupported_grant_type" });
      }
      if (path === "/auth/revoke" && req.method === "POST") {
        const form = new URLSearchParams(await readBody(req));
        state.revoked.push(form.get("token"));
        state.access.delete(form.get("token"));
        state.refresh.delete(form.get("token"));
        return send(res, 200, {});
      }
      if (path === "/mcp/whoami") {
        if (!bearer(req)) return send(res, 401, { error: "invalid_token" });
        return send(res, 200, {
          organization: { name: "Acme", slug: "acme" },
          scope: "All apps",
          approvalMode: state.approvalMode,
          user: { email: "ada@acme.test" },
        });
      }
      if (path === "/mcp") {
        if (!bearer(req)) {
          return send(res, 401, { error: "invalid_token" }, {
            "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp offline_access"`,
          });
        }
        if (req.method === "GET") return send(res, 405, { error: "no standalone stream" });
        if (req.method === "DELETE") return send(res, 200, {});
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
        const sessionRef = { id: null, requests: new Set() };
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (id) => {
            sessionRef.id = id;
            state.sessions.set(id, { transport, requests: sessionRef.requests });
          },
        });
        await mcpServer(sessionRef).connect(transport);
        await transport.handleRequest(req, res, message);
        return;
      }
      send(res, 404, { error: "not found" });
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
    url: `${base}/mcp`,
    /** Follow the authorization URL as a browser would and return the callback URL it lands on. */
    async approve(authorizationUrl) {
      const res = await fetch(authorizationUrl, { redirect: "manual" });
      const location = res.headers.get("location");
      if (res.status !== 302 || !location) throw new Error(`authorize answered ${res.status}: ${await res.text()}`);
      return new URL(location);
    },
    /** Every access token stops working, as if they expired early. */
    expireAccessTokens() {
      state.access.clear();
    },
    /** Executor forgets every MCP session (a restart). */
    forgetSessions() {
      state.sessions.clear();
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
