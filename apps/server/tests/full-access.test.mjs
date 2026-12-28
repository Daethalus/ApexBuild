// Full access to the user's computer (docs/architecture.md §10.1): who may
// turn it on, and which runs get it. The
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
let workspace;
let at;

const agentBody = (more = {}) => ({ name: `Agent ${randomUUID()}`, role: "manager", runtimes, ...more });
const create = async (more, as = browser, status = 201) =>
  (await request(`${at}/agents`, { ...as, method: "POST", body: agentBody(more), status })).data;
const patch = async (id, body, as = browser, status = 200) =>
  (await request(`${at}/agents/${id}`, { ...as, method: "PATCH", body, status })).data;
/** What "This computer" shows, and a change to it. */
const settings = async () => (await request("/api/workers", browser)).data.workers.find((worker) => worker.builtIn).settings;
const change = async (body, as = browser, status = 200) =>
  (await request("/api/workers/local/settings", { ...as, method: "PATCH", body, status })).data;
const setMode = (mode) => void (process.env.APEX_MODE = mode);

before(async () => {
  const { response } = await request("/api/auth/local?token=launch", { status: 302 });
  browser = { cookie: response.headers.getSetCookie()[0].split(";")[0] };
  key = { key: (await request("/api/api-keys", { ...browser, method: "POST", body: { name: "Agent's" }, status: 201 })).data.token };
  workspace = (await request("/api/workspaces", { ...browser, method: "POST", body: { name: "Mine" }, status: 201 })).data.workspace;
  at = `/api/workspaces/${workspace.slug}`;
});

test("it is off until a signed-in browser turns it on", async () => {
  assert.equal((await settings()).fullAccess, false);
  assert.equal((await change({ fullAccess: true })).settings.fullAccess, true);
  // A save that doesn't mention it keeps it, and the worker needn't start over for it.
  assert.equal((await change({ slots: 5 })).settings.fullAccess, true);
  const [row] = await sql`select runtime_revision from worker_settings where worker_id = 'local'`;
  assert.equal(row.runtime_revision, 0);
  assert.equal((await change({ fullAccess: false })).settings.fullAccess, false);
  for (const odd of ["true", 1, null]) await change({ fullAccess: odd }, browser, 400);
});

test("an API key can't turn it on, with a made-up cookie neither", async () => {
  await change({ fullAccess: true }, key, 401);
  await change({ fullAccess: true }, { ...key, cookie: `${browser.cookie.split("=")[0]}=nope` }, 401);
  assert.equal((await settings()).fullAccess, false);
});

test("it goes only with agents that run directly on the computer", async () => {
  await change({ fullAccess: true });
  assert.match((await change({ runtime: "container" }, browser, 400)).error, /directly on the computer/);
  await change({ runtime: "container", fullAccess: false });
  await change({ fullAccess: true }, browser, 400);
  // Going back doesn't bring it back.
  assert.equal((await change({ runtime: "local" })).settings.fullAccess, false);
});

test("agents have no such setting", async () => {
  const { agent } = await create({ fullAccess: true });
  assert.ok(!("fullAccess" in agent));
  assert.ok(!("fullAccess" in (await patch(agent.id, { fullAccess: true }, key)).agent));
  assert.equal((await settings()).fullAccess, false);
  assert.equal((await assignmentOf(await queue(agent.id))).fullAccess, false);
  // One that had it before this was the computer's setting doesn't keep it.
  await sql`update agents set full_access = 1 where id = ${agent.id}`;
  assert.equal((await assignmentOf(await queue(agent.id))).fullAccess, false);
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

test("server mode refuses it and hides it", async () => {
  await change({ fullAccess: true });
  setMode("server");
  try {
    assert.equal((await settings()).fullAccess, false);
    assert.match((await change({ fullAccess: true }, browser, 403)).error, /only in the desktop app/);
  } finally {
    setMode("local");
  }
  await change({ fullAccess: false });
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
  const { agent } = await create();
  await change({ fullAccess: true });
  const granted = await assignmentOf(await queue(agent.id));
  assert.equal(granted.isolation, "none");
  assert.equal(granted.fullAccess, true);
  assert.equal(granted.fullAccessOffered, false);
  assert.match(granted.environment, /user's own computer/);
  assert.match(granted.environment, /Nothing is sandboxed/);
  assert.doesNotMatch(granted.environment, /# Sandbox|You run in a sandbox/);

  // Not in a real sandbox, which has everything anyway.
  const contained = await assignmentOf(await queue(agent.id), "container");
  assert.equal(contained.fullAccess, false);
  assert.match(contained.environment, /You run in a sandbox/);

  // Not without the switch.
  await change({ fullAccess: false });
  const guarded = await assignmentOf(await queue(agent.id));
  assert.equal(guarded.fullAccess, false);
  assert.equal(guarded.fullAccessOffered, true);
  assert.match(guarded.environment, /not in a sandbox/);
  assert.match(guarded.environment, /"Full access to this computer" in Settings → This computer/);
});

test("turning it off reaches runs still in the queue; turning it on doesn't", async () => {
  const { agent } = await create();
  await change({ fullAccess: true });
  const queuedOn = await queue(agent.id);
  await change({ fullAccess: false });
  assert.equal((await assignmentOf(queuedOn)).fullAccess, false);

  // Its instructions are from when it was queued, before the user looked.
  const queuedOff = await queue(agent.id);
  await change({ fullAccess: true });
  assert.equal((await assignmentOf(queuedOff)).fullAccess, false);
  assert.equal((await assignmentOf(await queue(agent.id))).fullAccess, true);
  await change({ fullAccess: false });
});

test("in server mode no run gets it, whatever is stored", async () => {
  const { agent } = await create();
  await change({ fullAccess: true });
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
  } finally {
    setMode("local");
  }
  assert.equal((await settings()).fullAccess, true, "it is still stored");
  await change({ fullAccess: false });
});

test("the text for each case", () => {
  const full = isolationEnvironment({ isolation: "none", fullAccess: true });
  for (const part of [/user's own computer/, /nothing can be undone/, /Work in your working directory unless/, /Don't delete, overwrite or send away/]) {
    assert.match(full, part);
  }
  // Only on a machine that isn't a sandbox.
  assert.match(isolationEnvironment({ isolation: "vm", fullAccess: true }), /You run in a sandbox/);
});
