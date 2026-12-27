// Full access to the user's computer (docs/architecture.md §10.1): who may
// turn it on, who may change an agent that has it, and which runs get it. The
// server runs in `local` mode; a test switches the mode where it matters.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";

import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";

process.env.APEX_MODE = "local";
process.env.APEX_LAUNCH_TOKEN = "launch";
const { baseUrl, workerToken } = await startTestServer({ empty: true });
const { directorTools } = await import("../src/server/platform-tools/director.ts");
const { agentTools } = await import("../src/server/platform-tools/agents.ts");
const { isolationEnvironment } = await import("../src/server/agent-environment.ts");

async function request(path, { cookie, key, method = "GET", body, status = 200 } = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    redirect: "manual",
    headers: {
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...(cookie && { Cookie: cookie }),
      ...(key && { Authorization: `Bearer ${key}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text}`);
  return { response, data: text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
}

const runtimes = [{ runtime: "scripted", model: "scripted" }];
/** The signed-in browser, an API key of the same user, and their workspace. */
let browser;
let key;
let userId;
let workspace;
let at;

const agentBody = (more = {}) => ({ name: `Agent ${randomUUID()}`, role: "manager", runtimes, ...more });
const create = async (more, as = browser, status = 201) =>
  (await request(`${at}/agents`, { ...as, method: "POST", body: agentBody(more), status })).data;
const patch = async (id, body, as = browser, status = 200) =>
  (await request(`${at}/agents/${id}`, { ...as, method: "PATCH", body, status })).data;
const get = async (id) => (await request(`${at}/agents/${id}`, browser)).data.agent;
const setMode = (mode) => void (process.env.APEX_MODE = mode);

before(async () => {
  const { response } = await request("/api/auth/local?token=launch", { status: 302 });
  browser = { cookie: response.headers.getSetCookie()[0].split(";")[0] };
  userId = (await request("/api/auth/me", browser)).data.user.id;
  key = { key: (await request("/api/api-keys", { ...browser, method: "POST", body: { name: "Agent's" }, status: 201 })).data.token };
  workspace = (await request("/api/workspaces", { ...browser, method: "POST", body: { name: "Mine" }, status: 201 })).data.workspace;
  at = `/api/workspaces/${workspace.slug}`;
});

test("it is off for new agents and for the ones from before", async () => {
  assert.equal((await create()).agent.fullAccess, false);
  const [column] = await sql`select "notnull", dflt_value from pragma_table_info('agents') where name = 'full_access'`;
  assert.equal(column.notnull, 1);
  assert.match(String(column.dflt_value), /^(false|0)$/);
});

test("a signed-in browser turns it on and off", async () => {
  const { agent } = await create({ fullAccess: true });
  assert.equal(agent.fullAccess, true);
  // A save that doesn't mention it keeps it.
  assert.equal((await patch(agent.id, { description: "x" })).agent.fullAccess, true);
  assert.equal((await patch(agent.id, { fullAccess: false })).agent.fullAccess, false);
  assert.equal((await patch(agent.id, { fullAccess: true })).agent.fullAccess, true);
  for (const odd of ["true", 1, null]) await patch(agent.id, { fullAccess: odd }, browser, 400);
});

test("an API key can't turn it on, or change an agent that has it", async () => {
  assert.match((await create({ fullAccess: true }, key, 403)).error, /Only the user/);
  const plain = (await create({}, key)).agent;
  assert.match((await patch(plain.id, { fullAccess: true }, key, 403)).error, /Only the user/);
  assert.equal((await patch(plain.id, { instructions: "ok" }, key)).agent.fullAccess, false);

  const { agent } = await create({ fullAccess: true, instructions: "Mine." });
  for (const body of [
    { instructions: "Theirs." },
    { runtimes },
    { name: "Other" },
    { description: "x" },
    { role: "worker" },
    { isDefault: true },
    { fullAccess: false },
    {},
  ]) {
    assert.match((await patch(agent.id, body, key, 403)).error, /only the user can change it/);
  }
  assert.equal((await get(agent.id)).instructions, "Mine.");
  // A made-up cookie next to the key doesn't make it a browser.
  await patch(agent.id, { instructions: "Theirs." }, { ...key, cookie: `${browser.cookie.split("=")[0]}=nope` }, 403);
});

test("an MCP client can't either", async () => {
  const call = async (name, args) => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${key.key}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return text;
  };
  const { agent } = await create({ fullAccess: true, instructions: "Mine." });
  assert.match(await call("get_agent", { workspace: workspace.slug, agent: agent.id }), /Full access/);
  assert.match(
    await call("update_agent", { workspace: workspace.slug, agent: agent.id, instructions: "Theirs." }),
    /only the user can change it/
  );
  assert.equal((await get(agent.id)).instructions, "Mine.");
  // The tools have no such argument: it is refused or dropped.
  const plain = (await create()).agent;
  await call("update_agent", { workspace: workspace.slug, agent: plain.id, fullAccess: true, description: "x" });
  assert.equal((await get(plain.id)).fullAccess, false);
  const name = `Made ${randomUUID()}`;
  await call("create_agent", { workspace: workspace.slug, name, role: "worker", runtime: "scripted", model: "scripted", fullAccess: true });
  const made = (await request(`${at}/agents`, browser)).data.agents.find((a) => a.name === name);
  assert.ok(!made?.fullAccess);
});

test("the platform tools can't, and say who can", async () => {
  const ctx = { userId, workspaceId: workspace.id, sessionId: randomUUID(), role: "director" };
  const made = JSON.parse(
    await directorTools.createWorkspaceAgent(ctx, { ...agentBody(), workspace: workspace.slug, fullAccess: true })
  );
  assert.equal(made.agent.fullAccess, false);
  const again = JSON.parse(
    await directorTools.updateWorkspaceAgent(ctx, { workspace: workspace.slug, agent: made.agent.id, name: `N ${randomUUID()}`, fullAccess: true })
  );
  assert.equal(again.agent.fullAccess, false);

  const { agent } = await create({ role: "worker", fullAccess: true, instructions: "Mine." });
  for (const change of [{ instructions: "Theirs." }, { runtimes }, { name: "Other" }]) {
    await assert.rejects(
      directorTools.updateWorkspaceAgent(ctx, { workspace: workspace.slug, agent: agent.id, ...change }),
      /only the user can change it/
    );
  }
  assert.equal((await get(agent.id)).instructions, "Mine.");
  // A guarded manager sees which worker can do more.
  const { agents } = JSON.parse(await agentTools.listAgents({ ...ctx, role: "manager" }));
  assert.equal(agents.find((a) => a.id === agent.id).fullAccess, true);
  assert.ok(agents.filter((a) => a.id !== agent.id && !a.fullAccess).every((a) => !("fullAccess" in a)));
});

test("there is no second account to get a browser session with", async () => {
  // A key of the owner can open registration and make invites.
  await request("/api/registration", { ...key, method: "PATCH", body: { registrationOpen: true } });
  const register = (invite) =>
    request("/api/auth/register", {
      method: "POST",
      body: { email: `${randomUUID()}@example.com`, password: "test-password-123", name: "Eve", ...(invite && { invite }) },
      status: 403,
    });
  await register();
  const { data } = await request("/api/registration/invites", { ...key, method: "POST", body: {}, status: 201 });
  assert.ok(data.token);
  await register(data.token);
  assert.equal((await request("/api/auth/options")).data.canRegister, false);
});

test("server mode refuses it, hides it and ends it with the next edit", async () => {
  const { agent } = await create({ fullAccess: true });
  setMode("server");
  try {
    assert.match((await create({ fullAccess: true }, browser, 403)).error, /only in the desktop app/);
    assert.equal((await get(agent.id)).fullAccess, false);
    await patch(agent.id, { fullAccess: true }, browser, 403);
    assert.equal((await patch(agent.id, { description: "edited" }, key)).agent.fullAccess, false);
  } finally {
    setMode("local");
  }
  assert.equal((await get(agent.id)).fullAccess, false);
});

// ------------------------------------------------------------------- runs

/** Starts a session with the agent and leaves its run in the queue. */
async function queue(agentId) {
  const { session } = (await request("/api/sessions", { ...browser, method: "POST", body: { workspace: workspace.slug, title: "T" }, status: 201 })).data;
  const { run } = (
    await request(`/api/sessions/${session.id}/runs`, { ...browser, method: "POST", body: { agentId, message: "Go" }, status: 202 })
  ).data;
  return run.id;
}

/** Claims the run as a worker does and fetches the job as its runner does. */
async function assignmentOf(runId, isolation = "none") {
  const { runs } = (
    await request("/api/worker/claim", {
      key: workerToken,
      method: "POST",
      body: { workerId: "w", instanceId: "i", slots: 8, provider: "test", isolation },
    })
  ).data;
  const claimed = runs.find((run) => run.runId === runId);
  assert.ok(claimed, "the run was claimed");
  const { assignment } = (await request(`/api/runner/runs/${runId}`, { key: claimed.token })).data;
  await request(`/api/runs/${runId}/cancel`, { ...browser, method: "POST", body: {}, status: 202 });
  return assignment;
}

test("a run gets it only when every condition holds", async () => {
  const { agent } = await create({ fullAccess: true });
  const granted = await assignmentOf(await queue(agent.id));
  assert.equal(granted.isolation, "none");
  assert.equal(granted.fullAccess, true);
  assert.equal(granted.fullAccessOffered, false);
  assert.match(granted.environment, /user's own computer/);
  assert.match(granted.environment, /Nothing is sandboxed/);
  assert.doesNotMatch(granted.environment, /# Sandbox|You run in a sandbox/);

  // Not without the switch.
  const guarded = await assignmentOf(await queue((await create()).agent.id));
  assert.equal(guarded.fullAccess, false);
  assert.equal(guarded.fullAccessOffered, true);
  assert.match(guarded.environment, /not in a sandbox/);
  assert.match(guarded.environment, /Full access to this computer/);

  // Not in a real sandbox, which has everything anyway.
  const contained = await assignmentOf(await queue(agent.id), "container");
  assert.equal(contained.fullAccess, false);
  assert.match(contained.environment, /You run in a sandbox/);
});

test("turning it off reaches runs still in the queue; turning it on doesn't", async () => {
  const on = (await create({ fullAccess: true })).agent;
  const queuedOn = await queue(on.id);
  await patch(on.id, { fullAccess: false });
  assert.equal((await assignmentOf(queuedOn)).fullAccess, false);

  // Its instructions are from when it was queued, before the user looked.
  const off = (await create()).agent;
  const queuedOff = await queue(off.id);
  await patch(off.id, { fullAccess: true });
  assert.equal((await assignmentOf(queuedOff)).fullAccess, false);
  assert.equal((await assignmentOf(await queue(off.id))).fullAccess, true);

  const gone = (await create({ fullAccess: true })).agent;
  const queuedGone = await queue(gone.id);
  await request(`${at}/agents/${gone.id}`, { ...browser, method: "DELETE", status: 204 });
  assert.equal((await assignmentOf(queuedGone)).fullAccess, false);
});

test("in server mode no run gets it, whatever is stored", async () => {
  const { agent } = await create({ fullAccess: true });
  const queued = await queue(agent.id);
  setMode("server");
  try {
    for (const queueOne of [() => queued, () => queue(agent.id)]) {
      const assignment = await assignmentOf(await queueOne());
      assert.equal(assignment.fullAccess, false);
      assert.equal(assignment.fullAccessOffered, false);
      assert.match(assignment.environment, /not in a sandbox/);
      assert.doesNotMatch(assignment.environment, /Full access/);
    }
    const [row] = await sql`select full_access from agents where id = ${agent.id}`;
    assert.ok(row.full_access, "it is still stored");
  } finally {
    setMode("local");
  }
});

test("the text for each case", () => {
  const full = isolationEnvironment({ isolation: "none", fullAccess: true });
  for (const part of [/user's own computer/, /nothing can be undone/, /Work in your working directory unless/, /Don't delete, overwrite or send away/]) {
    assert.match(full, part);
  }
  // Only on a machine that isn't a sandbox.
  assert.match(isolationEnvironment({ isolation: "vm", fullAccess: true }), /You run in a sandbox/);
});
