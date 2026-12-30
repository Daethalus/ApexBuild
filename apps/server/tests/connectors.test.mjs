// Workspace connectors end to end: the test
// database, fake MCP servers (every kind of authentication, SSE, OAuth through
// a fake OAuth server, client credentials), what an admin writes in Settings,
// and agents calling connector tools through the platform-tool endpoint
// (`callPlatformTool`) exactly as a runner does.
//
// created here is removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";


import { startFakeOAuthServer } from "./helpers/fake-oauth-server.mjs";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.mjs";
// The fakes listen on 127.0.0.1, which the guard refuses unless allowed.
process.env.APEX_CONNECTORS_ALLOW_PRIVATE = "1";

const ORIGIN = "https://apex.example.test";

/** @type {typeof import("../src/server/connectors.ts")} */
let connectors;
/** @type {typeof import("../src/server/platform-tools/index.ts")} */
let platformTools;
/** @type {typeof import("../src/server/platform-tools/registry.ts")} */
let registry;
/** @type {typeof import("../src/server/runs.ts")} */
let runs;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
/** @type {typeof import("../src/server/db/schema.ts")} */
let schema;
/** @type {typeof import("drizzle-orm").eq} */
let eq;

let fake; // Bearer-token MCP server.
let oauthFake; // An OAuth MCP server.
let cimdFake; // An OAuth server with no dynamic registration, only client ID metadata documents.
const userIds = [];
const workspaceIds = [];
let ada; // Workspace admin.
let grace; // A member.
let ws;
let otherWs;

async function user(name) {
  const [row] = await sql`
    insert into users (email, name) values (${`connectors-${randomUUID()}@example.com`}, ${name}) returning id`;
  userIds.push(row.id);
  return row.id;
}

async function workspace(name, members) {
  const [row] = await sql`
    insert into workspaces (name, slug) values (${name}, ${`conn-${randomUUID().slice(0, 8)}`}) returning id, slug`;
  workspaceIds.push(row.id);
  for (const [member, role] of members) {
    await sql`insert into workspace_members (workspace_id, user_id, role) values (${row.id}, ${member}, ${role})`;
  }
  return row;
}

async function session(workspaceId, userId) {
  const [row] = await sql`
    insert into sessions (workspace_id, title, kind, user_id) values (${workspaceId}, 'Agent', 'chat', ${userId})
    returning id`;
  return row.id;
}

/** The connector specs a run of the workspace would get. */
const specsFor = (workspaceId, role = "manager") =>
  dbModule.db().transaction((tx) => connectors.connectorToolSpecsFor(tx, workspaceId, role));

/** A run in `sessionId` with the role's tools plus the workspace's connector tools, and its token. */
async function agentRun({ workspaceId = ws.id, userId = ada, role = "manager", sessionId, trigger = "user" } = {}) {
  const sid = sessionId ?? (await session(workspaceId, userId));
  const id = `run-${randomUUID()}`;
  const token = randomBytes(32).toString("base64url");
  const stored = {
    runId: id,
    sessionId: sid,
    role,
    agent: { id: randomUUID(), name: "Connector test", instructions: "", runtimes: [] },
    environment: "# Environment\n\nBase text.",
    tools: [...registry.toolSpecsFor(role), ...(await specsFor(workspaceId, role))],
    history: [],
    prompt: "Hello",
  };
  await sql`
    insert into runs (id, session_id, status, trigger, assignment, lease_expires_at, token_hash)
    values (${id}, ${sid}, 'running', ${trigger}, ${sql.json(stored)},
      now() + (60 * 1000), ${createHash("sha256").update(token).digest("hex")})`;
  return {
    id,
    sessionId: sid,
    tools: stored.tools.map((tool) => tool.name),
    specs: stored.tools,
    call: async (name, input, { callId = randomUUID(), waitMs = 95_000 } = {}) => {
      const result = await platformTools.callPlatformTool(id, token, name, { callId, input, waitMs });
      assert.equal(result.status, "ok", JSON.stringify(result));
      return result.value;
    },
    environment: async () => {
      const result = await runs.getAssignment(id, token);
      assert.equal(result.status, "ok");
      return result.value.environment;
    },
  };
}

/** Create a connector as Ada. */
const create = (input, workspaceId = ws.id) => connectors.createConnector({ workspaceId, userId: ada, input, origin: ORIGIN });
const update = (id, input, workspaceId = ws.id) => connectors.updateConnector({ workspaceId, connectorId: id, input, origin: ORIGIN });

before(async () => {
  fake = await startFakeMcpServer({
    authorize: (req) => req.headers.authorization === "Bearer sk-live-123" && req.headers["x-team"] === "core",
    instructions: "Echo is safe to call any time.",
  });
  oauthFake = await startFakeOAuthServer({ approvalMode: "automatic" });
  cimdFake = await startFakeOAuthServer({ approvalMode: "automatic", cimd: true });
  connectors = await import("../src/server/connectors.ts");
  platformTools = await import("../src/server/platform-tools/index.ts");
  registry = await import("../src/server/platform-tools/registry.ts");
  runs = await import("../src/server/runs.ts");
  dbModule = await import("../src/server/db/index.ts");
  schema = await import("../src/server/db/schema.ts");
  ({ eq } = await import("drizzle-orm"));

  ada = await user("Ada");
  grace = await user("Grace");
  ws = await workspace("Connectors", [
    [ada, "admin"],
    [grace, "member"],
  ]);
  otherWs = await workspace("Elsewhere", [[ada, "admin"]]);
});

after(async () => {
  await fake?.close();
  await oauthFake?.close();
  await cimdFake?.close();
  {
    for (const id of workspaceIds) {
      await sql`delete from sessions where workspace_id = ${id}`.catch(() => null);
      await sql`delete from workspaces where id = ${id}`.catch(() => null);
    }
    for (const id of userIds) await sql`delete from users where id = ${id}`.catch(() => null);
  }
});

let linear; // The bearer connector, created below.

test("a workspace without connectors gives agents no connector tools", async (t) => {
  assert.deepEqual(await specsFor(ws.id), []);
  for (const role of ["manager", "worker", "director"]) {
    const names = registry.toolSpecsFor(role).map((spec) => spec.name);
    assert.equal(names.includes("call_connector_tool"), false, role);
  }
  const info = await connectors.connectorsInfo(ws.id, ORIGIN);
  assert.deepEqual(info.connectors, []);
  assert.equal(info.callbackUrl, `${ORIGIN}/api/connectors/callback`);
  assert.equal(info.maxDirectTools, 60);
});

test("what an admin writes is checked", async (t) => {
  const base = { name: "Bad", url: fake.url, auth: { type: "bearer" }, secrets: { token: "x" } };
  const refused = async (input, pattern) =>
    assert.rejects(create({ ...base, ...input }), (err) => err.status === 400 && pattern.test(err.message), JSON.stringify(input));
  await refused({ name: " " }, /name is required/);
  await refused({ url: "ftp://example.com" }, /can't be used/);
  await refused({ auth: { type: "magic" } }, /Unknown authentication/);
  await refused({ secrets: {} }, /needs the token/);
  await refused({ auth: { type: "header" }, secrets: { headerValue: "k" } }, /API key header is required/);
  await refused({ auth: { type: "header", headerName: "Content-Type" }, secrets: { headerValue: "k" } }, /sets it itself/);
  await refused({ auth: { type: "query", queryParam: "a b" }, secrets: { queryValue: "k" } }, /query parameter takes/);
  await refused({ auth: { type: "client_credentials" }, secrets: { clientSecret: "s" } }, /client ID is required/);
  await refused({ headers: [{ name: "Authorization", value: "x" }] }, /sets the Authorization header/);
  await refused({ headers: [{ name: "X-A", value: "1" }, { name: "x-a", value: "2" }] }, /there twice/);
  await refused({ headers: [{ name: "X-A", value: "a\r\nInjected: 1" }] }, /line breaks/);
  await refused({ headers: [{ name: "X-A" }] }, /needs a value/);
  await refused({ slug: "Bad Slug!" }, /tool prefix takes/);
  const [{ count }] = await sql`select count(*) as count from connectors where workspace_id = ${ws.id}`;
  assert.equal(count, 0);
});

test("an admin adds a bearer connector: its tools are listed and its secrets encrypted", async (t) => {
  linear = await create({
    name: "Linear",
    url: fake.url,
    description: "Our product team's issues.",
    auth: { type: "bearer" },
    // Pasted with its scheme.
    secrets: { token: "Bearer sk-live-123" },
    headers: [{ name: "X-Team", value: "core" }],
  });
  assert.equal(linear.status, "ready", linear.lastError);
  assert.equal(linear.slug, "linear");
  assert.equal(linear.resolvedTransport, "http");
  assert.deepEqual(linear.server, { name: "fake-mcp", version: "1.2.3" });
  assert.deepEqual(linear.headers, ["X-Team"]);
  assert.equal(linear.secrets.token, true);
  assert.equal(JSON.stringify(linear).includes("sk-live-123"), false, "no secret is ever sent back");
  const echo = linear.tools.find((tool) => tool.name === "echo");
  assert.deepEqual(
    { toolName: echo.toolName, enabled: echo.enabled, readOnly: echo.readOnly },
    { toolName: "linear__echo", enabled: true, readOnly: true }
  );
  assert.equal(linear.tools.find((tool) => tool.name === "Create-Issue").toolName, "linear__create_issue");
  assert.equal(linear.tools.find((tool) => tool.name === "free_form").toolName, null);

  const [row] = await sql`select secrets_ciphertext, header_names, auth from connectors where id = ${linear.id}`;
  assert.ok(row.secrets_ciphertext.startsWith("v1:"));
  assert.equal(row.secrets_ciphertext.includes("sk-live-123"), false);
  assert.equal(row.secrets_ciphertext.includes("core"), false);
  assert.deepEqual(row.auth, { type: "bearer" });
  assert.deepEqual(fake.lastHeaders().authorization, "Bearer sk-live-123");

  // Names are the workspace's: a second "Linear" gets its own prefix, a taken one is refused.
  const second = await create({ name: "Linear", url: fake.url, auth: { type: "none" }, enabled: false });
  assert.equal(second.slug, "linear_2");
  assert.equal(second.status, "disabled");
  await assert.rejects(create({ name: "Other", slug: "linear", url: fake.url, auth: { type: "none" } }), (err) => err.status === 409);
  assert.equal(await connectors.deleteConnector(ws.id, second.id), true);
});

test("every agent of the workspace gets the tools and the Connectors section, never a director", async (t) => {
  for (const role of ["manager", "worker"]) {
    const specs = await specsFor(ws.id, role);
    const names = specs.map((spec) => spec.name);
    assert.deepEqual(names.slice(0, 2), ["list_connector_tools", "call_connector_tool"], role);
    assert.ok(names.includes("linear__echo"));
    assert.ok(names.includes("linear__conditional"));
    assert.equal(names.includes("linear__free_form"), false);
    const echo = specs.find((spec) => spec.name === "linear__echo");
    assert.equal(echo.timeoutMs, 95_000);
    assert.equal(echo.inputSchema.type, "object");
    assert.match(echo.description, /^Tool `echo` of the "Linear" connector/);
    assert.match(echo.description, /It only reads\./);
    assert.match(specs.find((spec) => spec.name === "linear__delete_everything").description, /may change or delete data/);
  }
  assert.deepEqual(await specsFor(ws.id, "director"), []);
  assert.deepEqual(await specsFor(otherWs.id), [], "another workspace's connectors are its own");

  const environment = await (await agentRun()).environment();
  assert.match(environment, /# Connectors/);
  assert.match(environment, /- Linear \(`linear`\): 9 tools, 8 of them tools of their own \(linear__echo, linear__create_issue/);
  assert.match(environment, /Our product team's issues\./);
  assert.match(environment, /<connector-instructions connector="linear">\nEcho is safe to call any time\.\n<\/connector-instructions>/);
  assert.match(environment, /apex-connectors article/);
  assert.match(await (await agentRun({ role: "worker" })).environment(), /say so in your final report/);
});

test("queued runs get the tools: managers, subagents and workflow nodes, never a director", async (t) => {
  const agent = {
    id: randomUUID(),
    name: "Queued",
    instructions: "",
    runtimes: [{ id: "claude", name: "Claude", model: { id: "claude-test", name: "Claude test" } }],
  };
  const queue = (role, trigger, tools) =>
    session(ws.id, ada).then((sessionId) => dbModule.db().transaction(async (tx) => {
      const [row] = await tx.select().from(schema.sessions).where(eq(schema.sessions.id, sessionId));
      const run = await runs.queueRun(tx, { session: row, prompt: "Hi", events: [], agent, role, trigger, ...(tools && { tools }) });
      const [stored] = await tx.select({ assignment: schema.runs.assignment }).from(schema.runs).where(eq(schema.runs.id, run.id));
      return stored.assignment.tools.map((tool) => tool.name);
    }));
  const connectorNames = (names) => names.filter((name) => name.includes("__") || name.endsWith("_connector_tool") || name === "list_connector_tools");
  const manager = connectorNames(await queue("manager", "user"));
  assert.ok(manager.includes("linear__echo") && manager.includes("call_connector_tool"));
  assert.deepEqual(connectorNames(await queue("worker", "subagent")), manager);
  // A workflow node has no platform tools of its own, but gets the connectors'.
  assert.deepEqual(await queue("manager", "workflow", []), manager);
  assert.deepEqual(connectorNames(await queue("director", "user")), []);
});

test("agents call connector tools directly and through call_connector_tool", async (t) => {
  const agent = await agentRun();
  const echoed = await agent.call("linear__echo", { text: "hi" });
  assert.deepEqual(echoed, { content: "echo: hi", isError: false });
  assert.equal(fake.lastHeaders()["x-team"], "core");

  const created = await agent.call("linear__create_issue", { title: "Bug", labels: ["bug"] });
  assert.equal(created.isError, false, created.content);
  assert.deepEqual(fake.state.calls.at(-1), { tool: "Create-Issue", args: { title: "Bug", labels: ["bug"] }, session: fake.state.calls.at(-1).session });

  // Free-form input only goes through call_connector_tool, with its keys as they are.
  const free = await agent.call("call_connector_tool", { connector: "Linear", tool: "free_form", arguments: { anything: { nested: 1 } } });
  assert.equal(free.isError, false, free.content);
  assert.deepEqual(fake.state.calls.at(-1).args, { anything: { nested: 1 } });

  const failed = await agent.call("linear__fail", {});
  assert.deepEqual(failed, { content: "Error: it broke", isError: true });
  const unknown = await agent.call("call_connector_tool", { connector: "linear", tool: "nope" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content, /has no tool "nope"/);
  const nowhere = await agent.call("call_connector_tool", { connector: "github", tool: "x" });
  assert.match(nowhere.content, /no connector "github".*linear/);

  const listed = await agent.call("list_connector_tools", { connector: "linear", query: "issue" });
  const parsed = JSON.parse(listed.content);
  assert.deepEqual(parsed.tools.map((tool) => [tool.name, tool.toolName]), [["Create-Issue", "linear__create_issue"]]);
  assert.ok(parsed.tools[0].inputSchema.definitions, "the server's own schema");

  // A tool a director's run could never be given.
  const director = await agentRun({ role: "director" });
  const refused = await director.call("linear__echo", { text: "x" });
  assert.equal(refused.isError, true);
});

test("a conversation keeps its MCP session across runs, and a subagent shares its manager's", async (t) => {
  const first = await agentRun();
  await first.call("linear__remember", { value: "blue" });
  await sql`update runs set status = 'completed' where id = ${first.id}`;
  const next = await agentRun({ sessionId: first.sessionId });
  assert.match((await next.call("linear__remember", {})).content, /"blue"/);

  const sub = await agentRun({ role: "worker" });
  await sql`
    insert into subagents (workspace_id, parent_session_id, session_id, batch_id, agent_id, agent_name, title, prompt, run_id)
    values (${ws.id}, ${first.sessionId}, ${sub.sessionId}, ${randomUUID()}, ${randomUUID()}, 'Worker', 'Help', 'Help', ${sub.id})`;
  assert.match((await sub.call("linear__remember", {})).content, /"blue"/);

  const other = await agentRun({ userId: grace });
  assert.match((await other.call("linear__remember", {})).content, /null/);
});

test("a retried call runs the server's tool once", async (t) => {
  const agent = await agentRun();
  const callId = randomUUID();
  const before = fake.state.calls.length;
  const [one, two] = await Promise.all([
    agent.call("linear__echo", { text: "once" }, { callId }),
    new Promise((resolve) => setTimeout(resolve, 20)).then(() => agent.call("linear__echo", { text: "once" }, { callId })),
  ]);
  assert.deepEqual(one, two);
  assert.equal(fake.state.calls.length, before + 1);
});

test("admins turn tools and connectors off, edit settings and keep secrets they don't retype", async (t) => {
  const agent = await agentRun();
  const off = await update(linear.id, { disabledTools: ["echo", "delete_everything"] });
  assert.equal(off.tools.find((tool) => tool.name === "echo").enabled, false);
  assert.equal(off.tools.find((tool) => tool.name === "echo").toolName, null);
  const names = (await specsFor(ws.id)).map((spec) => spec.name);
  assert.equal(names.includes("linear__echo"), false);
  assert.equal(names.includes("linear__delete_everything"), false);
  // A run that still has the tool is refused when it calls it.
  const refused = await agent.call("linear__echo", { text: "x" });
  assert.match(refused.content, /turned .*"echo" off/);

  // Renamed, described anew: the secrets and the header's value stay.
  const renamed = await update(linear.id, { name: "Linear (prod)", description: "Prod.", headers: [{ name: "X-Team" }], disabledTools: [] });
  assert.equal(renamed.name, "Linear (prod)");
  assert.equal(renamed.slug, "linear", "the tool prefix stays");
  assert.equal(renamed.status, "ready");
  assert.equal((await agent.call("linear__echo", { text: "still" })).content, "echo: still");

  // A wrong token is kept, but the server refuses it: the connector shows why.
  const wrong = await update(linear.id, { secrets: { token: "sk-wrong" } });
  assert.match(wrong.lastError, /refused the credentials/);
  assert.equal(wrong.status, "ready", "a static credential doesn't expire: the admin fixes it");
  const fixed = await update(linear.id, { secrets: { token: "sk-live-123" } });
  assert.equal(fixed.lastError, null);

  const disabled = await update(linear.id, { enabled: false });
  assert.equal(disabled.status, "disabled");
  assert.deepEqual(await specsFor(ws.id), []);
  assert.match((await agent.call("linear__echo", { text: "x" })).content, /turned the Linear \(prod\) connector off/);
  await update(linear.id, { enabled: true });
});

test("at most APEX_CONNECTOR_MAX_TOOLS tools are tools of their own; call_connector_tool reaches the rest", async (t) => {
  process.env.APEX_CONNECTOR_MAX_TOOLS = "2";
  try {
    const specs = await specsFor(ws.id);
    assert.deepEqual(specs.map((spec) => spec.name), ["list_connector_tools", "call_connector_tool", "linear__echo", "linear__create_issue"]);
    const agent = await agentRun();
    assert.match(await agent.environment(), /9 tools, 2 of them tools of their own \(linear__echo, linear__create_issue\); call_connector_tool calls the rest/);
    const viaGeneric = await agent.call("call_connector_tool", { connector: "linear", tool: "remember", arguments: { value: "x" } });
    assert.equal(viaGeneric.isError, false, viaGeneric.content);
  } finally {
    delete process.env.APEX_CONNECTOR_MAX_TOOLS;
  }
});

test("OAuth connectors: the admin who started the sign-in finishes it, tokens renew, a refused grant expires", async (t) => {
  const notion = await create({ name: "Notion", url: oauthFake.url, auth: { type: "oauth" } });
  assert.equal(notion.status, "needs_sign_in");
  assert.deepEqual(notion.tools, []);
  assert.equal((await specsFor(ws.id)).some((spec) => spec.name.startsWith("notion__")), false);

  const signIn = async (finisher) => {
    const { authorizationUrl } = await connectors.beginConnectorSignIn({ workspaceId: ws.id, connectorId: notion.id, userId: ada, origin: ORIGIN });
    const back = await oauthFake.approve(authorizationUrl);
    assert.equal(back.origin + back.pathname, `${ORIGIN}/api/connectors/callback`);
    return connectors.completeConnectorSignIn({ state: back.searchParams.get("state"), code: back.searchParams.get("code"), error: null, userId: finisher });
  };
  const hijacked = await signIn(grace);
  assert.match(hijacked.error, /Only the admin who started/);
  const registrations = oauthFake.state.registrations;
  const outcome = await signIn(ada);
  assert.deepEqual(outcome, { workspaceSlug: ws.slug, connectorId: notion.id, error: null });
  assert.equal(oauthFake.state.registrations, registrations, "the client registered for this callback is reused");

  const info = await connectors.connectorInfo(ws.id, notion.id, ORIGIN);
  assert.equal(info.status, "ready", info.lastError);
  assert.equal(info.connectedBy.id, ada);
  assert.deepEqual(info.tools.map((tool) => tool.name), ["skills", "search", "describe", "call", "execute", "resume"]);
  const [row] = await sql`select grant_ciphertext from connectors where id = ${notion.id}`;
  assert.ok(row.grant_ciphertext.startsWith("v1:"));

  const agent = await agentRun();
  assert.ok(agent.tools.includes("notion__search"));
  const found = await agent.call("notion__search", { query: "issues" });
  assert.equal(found.isError, false, found.content);

  // Tokens the server stops taking are renewed once, for concurrent calls too.
  const refreshes = oauthFake.state.refreshes;
  oauthFake.expireAccessTokens();
  const results = await Promise.all([agent.call("notion__search", { query: "a" }), agent.call("notion__search", { query: "b" })]);
  for (const result of results) assert.equal(result.isError, false, result.content);
  assert.equal(oauthFake.state.refreshes, refreshes + 1);

  // A grant refused for good expires: the connector is withheld until an admin signs in again.
  oauthFake.state.refuseRefresh = true;
  oauthFake.expireAccessTokens();
  try {
    const refused = await agent.call("notion__search", { query: "x" });
    assert.equal(refused.isError, true);
    assert.match(refused.content, /sign in again/);
  } finally {
    oauthFake.state.refuseRefresh = false;
  }
  assert.equal((await connectors.connectorInfo(ws.id, notion.id, ORIGIN)).status, "expired");
  assert.equal((await specsFor(ws.id)).some((spec) => spec.name.startsWith("notion__")), false);
  assert.match(await agent.environment(), /Notion \(`notion`\): unavailable now, its sign-in expired/);
  assert.equal((await signIn(ada)).error, null);
  assert.equal((await connectors.connectorInfo(ws.id, notion.id, ORIGIN)).status, "ready");

  // Removing it revokes the grant at the server.
  const revoked = oauthFake.state.revoked.length;
  assert.equal(await connectors.deleteConnector(ws.id, notion.id), true);
  assert.ok(oauthFake.state.revoked.length > revoked);
  assert.match((await agent.call("notion__search", { query: "x" })).content, /was removed/);
});

test("an OAuth server with CIMD only uses the metadata URL as client_id, per origin", async (t) => {
  const eleven = await create({ name: "ElevenLabs", url: cimdFake.url, auth: { type: "oauth" } });
  const signInFrom = async (origin) =>
    connectors.beginConnectorSignIn({ workspaceId: ws.id, connectorId: eleven.id, userId: ada, origin });

  const { authorizationUrl } = await signInFrom(ORIGIN);
  assert.equal(new URL(authorizationUrl).searchParams.get("client_id"), `${ORIGIN}/api/connectors/client-metadata`);
  assert.equal(cimdFake.state.registrations, 0, "no dynamic client registration");
  const back = await cimdFake.approve(authorizationUrl);
  assert.equal(back.origin + back.pathname, `${ORIGIN}/api/connectors/callback`);
  const outcome = await connectors.completeConnectorSignIn({
    state: back.searchParams.get("state"),
    code: back.searchParams.get("code"),
    error: null,
    userId: ada,
  });
  assert.equal(outcome.error, null);
  const info = await connectors.connectorInfo(ws.id, eleven.id, ORIGIN);
  assert.equal(info.status, "ready", info.lastError);
  assert.ok(info.tools.length > 0);

  // The same origin reuses the CIMD client; another origin gets its own
  // metadata document URL rather than reusing the old client_id.
  const again = await signInFrom(ORIGIN);
  assert.equal(new URL(again.authorizationUrl).searchParams.get("client_id"), `${ORIGIN}/api/connectors/client-metadata`);
  const otherOrigin = "https://other.example.test";
  const moved = await signInFrom(otherOrigin);
  assert.equal(new URL(moved.authorizationUrl).searchParams.get("client_id"), `${otherOrigin}/api/connectors/client-metadata`);
  assert.equal(cimdFake.state.registrations, 0);

  const revoked = cimdFake.state.revoked.length;
  assert.equal(await connectors.deleteConnector(ws.id, eleven.id), true);
  assert.ok(cimdFake.state.revoked.length > revoked);
});

test("client credentials and SSE servers work like the rest", async (t) => {
  const machine = await startFakeMcpServer({ clientCredentials: { clientId: "apex", clientSecret: "cc-secret" } });
  const sse = await startFakeMcpServer({ transports: ["sse"], authorize: (_req, url) => url.searchParams.get("key") === "q-1" });
  try {
    const cc = await create({ name: "Billing", url: machine.url, auth: { type: "client_credentials", clientId: "apex", scope: "read" }, secrets: { clientSecret: "cc-secret" } });
    assert.equal(cc.status, "ready", cc.lastError);
    const legacy = await create({ name: "Legacy", url: sse.sseUrl, auth: { type: "query", queryParam: "key" }, secrets: { queryValue: "q-1" } });
    assert.equal(legacy.status, "ready", legacy.lastError);
    assert.equal(legacy.resolvedTransport, "sse");

    const agent = await agentRun();
    assert.equal((await agent.call("billing__echo", { text: "paid" })).content, "echo: paid");
    assert.equal((await agent.call("legacy__echo", { text: "old" })).content, "echo: old");
    // One token, reused while it lasts.
    assert.equal(machine.state.tokenRequests.length, 1);
    const [row] = await sql`select grant_ciphertext from connectors where id = ${cc.id}`;
    assert.ok(row.grant_ciphertext.startsWith("v1:"));

    // A new secret needs a new token.
    await update(cc.id, { secrets: { clientSecret: "wrong" } });
    const info = await connectors.connectorInfo(ws.id, cc.id, ORIGIN);
    assert.match(info.lastError, /refused the client credentials/);
    await connectors.deleteConnector(ws.id, cc.id);
    await connectors.deleteConnector(ws.id, legacy.id);
  } finally {
    await machine.close();
    await sse.close();
  }
});

test("a workspace's connectors stay its own", async (t) => {
  await assert.rejects(connectors.connectorInfo(otherWs.id, linear.id, ORIGIN), (err) => err.status === 404);
  await assert.rejects(update(linear.id, { name: "Stolen" }, otherWs.id), (err) => err.status === 404);
  assert.equal(await connectors.deleteConnector(otherWs.id, linear.id), false);
  const elsewhere = await agentRun({ workspaceId: otherWs.id });
  assert.equal(elsewhere.tools.includes("linear__echo"), false);
  assert.equal(elsewhere.tools.includes("call_connector_tool"), false);
  // Even a run handed the tool's name can't reach another workspace's connector.
  await sql`update runs set assignment = json_insert(assignment, '$.tools[#]', json(${sql.json({ name: "linear__echo", description: "", inputSchema: { type: "object" } })})) where id = ${elsewhere.id}`;
  const stolen = await elsewhere.call("linear__echo", { text: "x" });
  assert.equal(stolen.isError, true);
  assert.match(stolen.content, /was removed from this workspace/);
});

test("deleting a workspace revokes the grants of its connectors", async () => {
  const doomed = await workspace("Doomed", [[ada, "admin"]]);
  const notion = await create({ name: "Notion", url: oauthFake.url, auth: { type: "oauth" } }, doomed.id);
  const { authorizationUrl } = await connectors.beginConnectorSignIn({ workspaceId: doomed.id, connectorId: notion.id, userId: ada, origin: ORIGIN });
  const { searchParams } = await oauthFake.approve(authorizationUrl);
  const signedIn = await connectors.completeConnectorSignIn({ state: searchParams.get("state"), code: searchParams.get("code"), error: null, userId: ada });
  assert.equal(signedIn.error, null);
  const revoked = oauthFake.state.revoked.length;
  const { deleteWorkspace } = await import("../src/server/workspace-deletion.ts");
  assert.equal(await deleteWorkspace(doomed.id), true);
  // After the deletion, which doesn't wait for the other server.
  for (let i = 0; i < 100 && oauthFake.state.revoked.length === revoked; i++) await sleep(20);
  assert.ok(oauthFake.state.revoked.length > revoked);
  assert.equal(await deleteWorkspace(doomed.id), false);
});
