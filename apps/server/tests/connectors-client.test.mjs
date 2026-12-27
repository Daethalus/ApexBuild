// The connectors' network side (docs/connectors.md §10) against fake MCP
// servers: every way to authenticate, credentials kept to the server's own
// origin, Streamable HTTP and SSE (and finding out which), MCP session reuse
// and recovery, client credentials, budgets and the URL checks. No database.
//
//   npm run test:connectors-client -w app
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

import { startFakeMcpServer } from "./helpers/fake-mcp-server.mjs";

// The fakes listen on 127.0.0.1: a private address the guard refuses by default.
process.env.APEX_CONNECTORS_ALLOW_PRIVATE = "1";

/** @type {typeof import("../src/server/connectors-client.ts")} */
let client;
/** @type {typeof import("../src/server/mcp-http.ts")} */
let mcpHttp;
const fakes = [];

before(async () => {
  client = await import("../src/server/connectors-client.ts");
  mcpHttp = await import("../src/server/mcp-http.ts");
});

after(async () => {
  for (const fake of fakes) await fake.close();
});

async function fake(options) {
  const started = await startFakeMcpServer(options);
  fakes.push(started);
  return started;
}

const none = { headers: {}, query: {} };

/** Connect with `auth`, list the tools and call `whoami`. */
function connect(url, auth = none, extra = {}) {
  return client.withConnectorMcp(
    { label: "Fake", url, transport: "http", detect: false, auth, budgetMs: 10_000, ...extra },
    async (mcp, signal) => {
      const listed = await client.listConnectorTools(mcp, signal);
      const seen = JSON.parse((await client.callConnectorTool(mcp, signal, "whoami", {}, 10_000)).text);
      return { listed, seen };
    }
  );
}

test("tools are listed with portable schemas, annotations and the server's name", async () => {
  const server = await fake({ instructions: "Use echo to test." });
  const { listed } = await connect(server.url);
  assert.deepEqual(listed.server, { name: "fake-mcp", version: "1.2.3" });
  assert.equal(listed.instructions, "Use echo to test.");
  const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.get("echo").title, "Echo");
  assert.equal(byName.get("echo").readOnly, true);
  assert.equal(byName.get("delete_everything").destructive, true);
  assert.ok(byName.get("Create-Issue").schema);
  assert.equal(byName.get("free_form").schema, null, "free-form input stays with call_connector_tool");
  assert.deepEqual(byName.get("free_form").inputSchema, { type: "object", additionalProperties: true });
});

test("a bearer token, an API key header, Basic auth, a query key and custom headers all reach the server", async () => {
  const bearer = await fake({ authorize: (req) => req.headers.authorization === "Bearer sk-live-123" });
  await assert.rejects(connect(bearer.url), (err) => err.status === 401 && err.signIn === false && /refused the credentials/.test(err.message));
  const { seen } = await connect(bearer.url, { headers: { Authorization: "Bearer sk-live-123" }, query: {} });
  assert.equal(seen.headers.authorization, "Bearer sk-live-123");

  const header = await fake({ authorize: (req) => req.headers["x-api-key"] === "key-1" && req.headers["x-team"] === "core" });
  const viaHeader = await connect(header.url, { headers: { "X-API-Key": "key-1", "X-Team": "core" }, query: {} });
  assert.equal(viaHeader.seen.headers["x-api-key"], "key-1");

  const basicValue = `Basic ${Buffer.from("ada:pw").toString("base64")}`;
  const basic = await fake({ authorize: (req) => req.headers.authorization === basicValue });
  await connect(basic.url, { headers: { Authorization: basicValue }, query: {} });

  const query = await fake({ authorize: (_req, url) => url.searchParams.get("api_key") === "q-1" });
  const viaQuery = await connect(query.url, { headers: {}, query: { api_key: "q-1" } });
  assert.equal(viaQuery.seen.query.api_key, "q-1");
  // Every MCP request carried it, the session's later ones too.
  const mcpRequests = query.state.requests.filter((request) => request.path === "/mcp");
  assert.ok(mcpRequests.length >= 3);
  assert.ok(mcpRequests.every((request) => request.query.api_key === "q-1"));
});

test("credentials never follow a redirect to another origin", async () => {
  const seen = [];
  const elsewhere = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  const target = `http://127.0.0.1:${elsewhere.address().port}/landing`;
  const redirector = createServer((_req, res) => res.writeHead(307, { location: target }).end());
  await new Promise((resolve) => redirector.listen(0, "127.0.0.1", resolve));
  try {
    const guarded = mcpHttp.guardedFetch(fetch, {
      allowPrivate: true,
      userAgent: "test",
      label: "Fake",
      error: (message) => new Error(message),
      sensitiveHeaders: ["X-API-Key"],
    });
    await guarded(`http://127.0.0.1:${redirector.address().port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer secret", "x-api-key": "secret", "x-other": "kept" },
      body: "{}",
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].authorization, undefined);
    assert.equal(seen[0]["x-api-key"], undefined);
    assert.equal(seen[0]["x-other"], "kept");
  } finally {
    redirector.close();
    elsewhere.close();
  }
});

test("SSE servers work, and automatic detection finds them", async () => {
  const sseOnly = await fake({ transports: ["sse"], authorize: (req) => req.headers["x-api-key"] === "k" });
  const auth = { headers: { "X-API-Key": "k" }, query: {} };
  const direct = await connect(sseOnly.sseUrl, auth, { transport: "sse" });
  assert.ok(direct.listed.tools.length > 3);
  // The POSTs to the session's endpoint carry the key too.
  assert.ok(sseOnly.state.requests.some((request) => request.path === "/messages" && request.headers["x-api-key"] === "k"));

  await assert.rejects(connect(sseOnly.sseUrl, auth), /Fake/);
  let found = null;
  const detected = await connect(sseOnly.sseUrl, auth, { detect: true, onTransport: (transport) => (found = transport) });
  assert.ok(detected.listed.tools.length > 3);
  assert.equal(found, "sse");

  // And the other way round: a remembered SSE that is Streamable HTTP now.
  const httpOnly = await fake({ transports: ["http"] });
  let switched = null;
  await connect(httpOnly.url, none, { transport: "sse", detect: true, onTransport: (transport) => (switched = transport) });
  assert.equal(switched, "http");
});

test("a conversation keeps its MCP session, and gets a new one when the server forgot it", async () => {
  const server = await fake();
  let stored = null;
  const session = { load: async () => stored, save: async (value) => void (stored = value) };
  const call = (args) =>
    client.withConnectorMcp(
      { label: "Fake", url: server.url, transport: "http", detect: false, auth: none, session, budgetMs: 10_000 },
      (mcp, signal) => client.callConnectorTool(mcp, signal, "remember", args, 10_000)
    );
  await call({ value: "blue" });
  assert.ok(stored?.id);
  assert.equal(JSON.parse((await call({})).text).value, "blue");
  assert.equal(server.state.initializes, 1);

  server.forgetSessions();
  assert.equal(JSON.parse((await call({})).text).value, null);
  assert.equal(server.state.initializes, 2);
});

test("an expiring token is renewed once after a 401", async () => {
  let valid = "old";
  const server = await fake({ authorize: (req) => req.headers.authorization === `Bearer ${valid}` });
  valid = "new";
  const asked = [];
  const auth = { headers: {}, query: {}, token: async (fresh) => (asked.push(fresh), fresh ? "new" : "old") };
  await connect(server.url, auth);
  assert.deepEqual(asked, [false, true]);

  const refusing = { headers: {}, query: {}, token: async () => "never" };
  await assert.rejects(connect(server.url, refusing), (err) => err.signIn === true && /sign in again/.test(err.message));
});

test("client credentials: discovered or given token endpoints, Basic or in the body", async () => {
  const server = await fake({ clientCredentials: { clientId: "app id", clientSecret: "s3cr3t:+" } });
  const tokens = await client.clientCredentialsToken({ label: "Fake", serverUrl: server.url, clientId: "app id", clientSecret: "s3cr3t:+", scope: "read write" });
  assert.equal(tokens.token_type, "Bearer");
  assert.ok(tokens.obtained_at > 0);
  assert.deepEqual(server.state.tokenRequests.at(-1), { via: "basic", grant: "client_credentials", scope: "read write", resource: server.url });
  const { seen } = await connect(server.url, { headers: {}, query: {}, token: async () => tokens.access_token });
  assert.equal(seen.headers.authorization, `Bearer ${tokens.access_token}`);

  await assert.rejects(
    client.clientCredentialsToken({ label: "Fake", serverUrl: server.url, clientId: "app id", clientSecret: "wrong" }),
    (err) => err.status === 401 && /refused the client credentials: invalid_client \(wrong secret\)/.test(err.message)
  );

  // A server that only takes the secret in the body, and says so.
  const postOnly = await fake({ clientCredentials: { clientId: "a", clientSecret: "b", methods: ["client_secret_post"] } });
  await client.clientCredentialsToken({ label: "Fake", serverUrl: postOnly.url, clientId: "a", clientSecret: "b" });
  assert.equal(postOnly.state.tokenRequests.at(-1).via, "post");

  // A token URL given by hand, on a server that doesn't say what it takes: Basic, then the body.
  const quiet = await fake({ clientCredentials: { clientId: "a", clientSecret: "b", methods: ["client_secret_post"] } });
  await client.clientCredentialsToken({ label: "Fake", serverUrl: quiet.url, tokenUrl: `${quiet.base}/auth/token`, clientId: "a", clientSecret: "b" });
  assert.deepEqual(quiet.state.tokenRequests.map((request) => request.via), ["basic", "post"]);
});

test("a call that outlives its budget says what may have happened; a tool's failure is the model's", async () => {
  const server = await fake();
  await assert.rejects(
    client.withConnectorMcp(
      { label: "Fake", url: server.url, transport: "http", detect: false, auth: none, budgetMs: 1_000 },
      (mcp, signal) => client.callConnectorTool(mcp, signal, "slow", {}, 1_000)
    ),
    (err) => err.status === 504 && /may still have run/.test(err.message)
  );
  const failed = await client.withConnectorMcp(
    { label: "Fake", url: server.url, transport: "http", detect: false, auth: none, budgetMs: 5_000 },
    (mcp, signal) => client.callConnectorTool(mcp, signal, "fail", {}, 5_000)
  );
  assert.deepEqual(failed, { isError: true, text: "Error: it broke" });
});

// ---------------------------------------------------------------------------
// OAuth sign-in: CIMD and DCR

const MCP_SERVER = "https://mcp.example.test/mcp";
const AUTH_SERVER = "https://auth.example.test";
const CONNECTOR_REDIRECT = "https://apex.example.test/api/connectors/callback";
const METADATA_URL = "https://apex.example.test/api/connectors/client-metadata";

/**
 * A fake authorization server reached through `fetchFn`: metadata (with CIMD,
 * DCR or both), registration, token exchange/refresh and revocation.
 */
function fakeOAuthFetch({ cimd = false, registration = false } = {}) {
  const seen = { requests: [], registrations: [], tokenRequests: [], revocations: [] };
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchFn = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.href);
    const method = (init.method ?? "GET").toUpperCase();
    seen.requests.push(`${method} ${url.href}`);
    if (url.pathname.includes("oauth-protected-resource")) {
      return json({ resource: MCP_SERVER, authorization_servers: [AUTH_SERVER] });
    }
    if (url.pathname.includes("oauth-authorization-server")) {
      return json({
        issuer: AUTH_SERVER,
        authorization_endpoint: `${AUTH_SERVER}/authorize`,
        token_endpoint: `${AUTH_SERVER}/token`,
        revocation_endpoint: `${AUTH_SERVER}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        ...(cimd && { client_id_metadata_document_supported: true }),
        ...(registration && { registration_endpoint: `${AUTH_SERVER}/register` }),
      });
    }
    if (url.pathname === "/register" && method === "POST") {
      const metadata = JSON.parse(String(init.body ?? "{}"));
      seen.registrations.push(metadata);
      return json({ ...metadata, client_id: "dcr-client-1", client_id_issued_at: 1 }, 201);
    }
    if (url.pathname === "/token" && method === "POST") {
      const form = new URLSearchParams(String(init.body ?? ""));
      seen.tokenRequests.push({
        grant: form.get("grant_type"),
        clientId: form.get("client_id"),
        clientSecret: form.get("client_secret"),
        refresh: form.get("refresh_token"),
      });
      if (form.get("grant_type") === "authorization_code") {
        return json({ access_token: "at-code", token_type: "Bearer", expires_in: 3600, refresh_token: "rt-1" });
      }
      if (form.get("grant_type") === "refresh_token") {
        return json({ access_token: "at-refresh", token_type: "Bearer", expires_in: 3600, refresh_token: "rt-2" });
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }
    if (url.pathname === "/revoke" && method === "POST") {
      seen.revocations.push(Object.fromEntries(new URLSearchParams(String(init.body ?? ""))));
      return json({});
    }
    return json({ error: "not_found" }, 404);
  };
  return { fetchFn, seen };
}

test("a server advertising client ID metadata documents gets our metadata URL as its client_id", async () => {
  const fake = fakeOAuthFetch({ cimd: true });
  const started = await client.startConnectorSignIn({
    label: "ElevenLabs",
    serverUrl: MCP_SERVER,
    redirectUrl: CONNECTOR_REDIRECT,
    state: "state-1",
    fetchFn: fake.fetchFn,
  });
  const authorizationUrl = new URL(started.authorizationUrl);
  assert.equal(authorizationUrl.origin + authorizationUrl.pathname, `${AUTH_SERVER}/authorize`);
  assert.equal(authorizationUrl.searchParams.get("client_id"), METADATA_URL);
  assert.equal(authorizationUrl.searchParams.get("redirect_uri"), CONNECTOR_REDIRECT);
  assert.equal(fake.seen.registrations.length, 0, "no dynamic client registration");
  assert.equal(started.pending.client?.client_id, METADATA_URL);
  assert.equal(started.pending.client?.client_secret, undefined);

  // The CIMD client works for the code exchange, a refresh and revocation.
  const grant = await client.finishConnectorSignIn("ElevenLabs", started.pending, "code-1", fake.fetchFn);
  assert.equal(grant.tokens.access_token, "at-code");
  assert.equal(grant.client.client_id, METADATA_URL);
  assert.deepEqual(fake.seen.tokenRequests.at(-1), {
    grant: "authorization_code",
    clientId: METADATA_URL,
    clientSecret: null,
    refresh: null,
  });
  const renewed = await client.refreshConnectorGrant("ElevenLabs", grant, fake.fetchFn);
  assert.equal(renewed.tokens.access_token, "at-refresh");
  assert.equal(fake.seen.tokenRequests.at(-1).grant, "refresh_token");
  assert.equal(fake.seen.tokenRequests.at(-1).clientId, METADATA_URL);
  assert.equal(fake.seen.tokenRequests.at(-1).refresh, "rt-1");
  assert.equal(await client.revokeConnectorGrant("ElevenLabs", renewed, fake.fetchFn), true);
  assert.equal(fake.seen.revocations.length, 2);
  assert.ok(fake.seen.revocations.every((request) => request.client_id === METADATA_URL));
});

test("DCR still registers when a server doesn't advertise CIMD, or the origin isn't https", async () => {
  const dcr = fakeOAuthFetch({ registration: true });
  const registered = await client.startConnectorSignIn({
    label: "Fake",
    serverUrl: MCP_SERVER,
    redirectUrl: CONNECTOR_REDIRECT,
    state: "state-2",
    fetchFn: dcr.fetchFn,
  });
  assert.equal(new URL(registered.authorizationUrl).searchParams.get("client_id"), "dcr-client-1");
  assert.equal(dcr.seen.registrations.length, 1);
  assert.deepEqual(dcr.seen.registrations[0].redirect_uris, [CONNECTOR_REDIRECT]);
  assert.equal(registered.pending.client?.client_id, "dcr-client-1");

  // A CIMD-advertising server on an http local origin: the metadata URL is
  // not sent (the SDK refuses non-https clientMetadataUrl), DCR is used.
  const local = fakeOAuthFetch({ cimd: true, registration: true });
  const dev = await client.startConnectorSignIn({
    label: "Fake",
    serverUrl: MCP_SERVER,
    redirectUrl: "http://localhost:3000/api/connectors/callback",
    state: "state-3",
    fetchFn: local.fetchFn,
  });
  assert.equal(new URL(dev.authorizationUrl).searchParams.get("client_id"), "dcr-client-1");
  assert.equal(local.seen.registrations.length, 1);
});

test("an admin-entered client ID wins over CIMD", async () => {
  const fake = fakeOAuthFetch({ cimd: true });
  const started = await client.startConnectorSignIn({
    label: "Fake",
    serverUrl: MCP_SERVER,
    redirectUrl: CONNECTOR_REDIRECT,
    state: "state-4",
    client: { client_id: "admin-client", client_secret: "admin-secret" },
    fetchFn: fake.fetchFn,
  });
  assert.equal(new URL(started.authorizationUrl).searchParams.get("client_id"), "admin-client");
  assert.equal(fake.seen.registrations.length, 0);
});

test("OAuth failures answer 424 Failed Dependency, not a Cloudflare-intercepted 502", async () => {
  assert.equal(new client.ConnectorError("x").status, 424);
  const fake = fakeOAuthFetch({ cimd: false, registration: false });
  await assert.rejects(
    client.startConnectorSignIn({
      label: "Fake",
      serverUrl: MCP_SERVER,
      redirectUrl: CONNECTOR_REDIRECT,
      state: "state-5",
      fetchFn: fake.fetchFn,
    }),
    (err) => err instanceof client.ConnectorError && err.status === 424 && /dynamic client registration/.test(err.message)
  );
});

test("the client metadata route serves ApexBuild's CIMD document for the public origin", async () => {
  const previous = process.env.APEX_PUBLIC_URL;
  process.env.APEX_PUBLIC_URL = "https://apex.example.test/";
  try {
    const { GET } = await import("../src/routes/api/connectors/client-metadata/route.ts");
    const response = await GET(new Request("http://internal:3000/api/connectors/client-metadata"));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.match(response.headers.get("cache-control") ?? "", /public/);
    const document = await response.json();
    assert.deepEqual(document, {
      client_id: "https://apex.example.test/api/connectors/client-metadata",
      client_name: "ApexBuild",
      redirect_uris: [
        "https://apex.example.test/api/connectors/callback",
        "https://apex.example.test/api/executor/callback",
      ],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });

    delete process.env.APEX_PUBLIC_URL;
    const local = await GET(new Request("https://apex.example.test/api/connectors/client-metadata"));
    assert.equal((await local.json()).client_id, "https://apex.example.test/api/connectors/client-metadata");
  } finally {
    if (previous === undefined) delete process.env.APEX_PUBLIC_URL;
    else process.env.APEX_PUBLIC_URL = previous;
  }
});

test("connector URLs must be https and public unless the operator allows otherwise", async () => {
  assert.equal(client.connectorUrlError("https://mcp.linear.app/mcp", false), null);
  assert.equal(client.connectorUrlError("https://mcp.example.com/sse?team=1", false), null);
  assert.match(client.connectorUrlError("http://mcp.example.com/mcp", false), /https/);
  assert.match(client.connectorUrlError("https://127.0.0.1/mcp", false), /private/);
  assert.match(client.connectorUrlError("https://metadata.internal/mcp", false), /private/);
  assert.match(client.connectorUrlError("https://user:pw@mcp.example.com/mcp", false), /Basic auth/);
  assert.match(client.connectorUrlError("https://mcp.example.com/mcp#x", false), /fragment/);
  assert.equal(client.connectorUrlError("http://127.0.0.1:3000/mcp", true), null);

  const previous = process.env.APEX_CONNECTORS_ALLOW_PRIVATE;
  process.env.APEX_CONNECTORS_ALLOW_PRIVATE = "0";
  try {
    const server = await fake();
    await assert.rejects(connect(server.url), /isn't https/);
  } finally {
    process.env.APEX_CONNECTORS_ALLOW_PRIVATE = previous;
  }
});
