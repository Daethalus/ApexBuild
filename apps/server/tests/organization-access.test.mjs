// Who an organization keeps out: someone outside it gets the same answers as
// for things that don't exist, and someone removed loses access at once. And
// the rules that hold however many requests arrive together.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

let baseUrl;
before(async () => {
  ({ baseUrl } = await startTestServer());
});

const call = (path, { as, method = "GET", body, headers } = {}) =>
  fetch(new URL(`/api${path}`, baseUrl), {
    method,
    headers: { "Content-Type": "application/json", Cookie: as.cookie, ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

async function api(path, options = {}) {
  const { status = 200 } = options;
  const response = await call(path, options);
  const text = await response.text();
  assert.equal(response.status, status, `${options.method ?? "GET"} ${path}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function signUp(name) {
  const response = await fetch(new URL("/api/auth/register", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `access-${randomUUID()}@example.com`, password: "test-password-123", name }),
  });
  assert.equal(response.status, 201);
  const { user } = await response.json();
  return { cookie: response.headers.getSetCookie()[0].split(";")[0], id: user.id };
}

const createOrganization = async (as, name) =>
  (await api("/organizations", { as, method: "POST", body: { name }, status: 201 })).organization;
const createWorkspace = async (as, organizationId) =>
  (await api("/workspaces", { as, method: "POST", body: { name: "Access", organizationId }, status: 201 })).workspace;
const add = (as, organization, person, role = "member") =>
  api(`/organizations/${organization.id}/members`, {
    as,
    method: "POST",
    body: { userId: person.id, role },
    status: 201,
  });

/** A workspace with a task, its session, a file, a knowledge article and the member who can see them. */
async function setUp() {
  const [admin, member] = [await signUp("Admin"), await signUp("Member")];
  const organization = await createOrganization(admin, "Team");
  await add(admin, organization, member);
  const workspace = await createWorkspace(admin, organization.id);
  const base = `/workspaces/${workspace.slug}`;
  const { task } = await api(`${base}/tasks`, { as: admin, method: "POST", body: { title: "T" }, status: 201 });
  const { session } = await api("/sessions", { as: member, method: "POST", body: { workspace: workspace.slug, title: "S" }, status: 201 });
  const uploaded = await fetch(new URL(`/api/sessions/${session.id}/files?name=a.txt`, baseUrl), {
    method: "POST",
    headers: { "Content-Type": "text/plain", Cookie: member.cookie },
    body: "secret",
  });
  assert.equal(uploaded.status, 201);
  const { file } = await uploaded.json();
  return { admin, member, organization, workspace, base, task, session, file };
}

/** Requests about the workspace, each with what it says to someone who may make it. */
const requestsFor = ({ base, workspace, task, session, file }) => [
  [base, "PATCH", { description: "Mine" }],
  [`${base}/access`, "GET"],
  [`${base}/members`, "GET"],
  [`${base}/tasks`, "GET"],
  [`/tasks/${task.id}`, "GET"],
  [`${base}/tasks`, "POST", { title: "Mine" }],
  [`/sessions?workspace=${workspace.slug}`, "GET"],
  ["/sessions", "POST", { workspace: workspace.slug }],
  [`/sessions/${session.id}`, "GET"],
  [`/sessions/${session.id}/events`, "GET"],
  [`/sessions/${session.id}/runs`, "POST", { message: "hello" }],
  [`/files/${file.id}`, "GET"],
  [`${base}/knowledge`, "GET"],
  [`${base}/agents`, "GET"],
  [`${base}/repositories`, "GET"],
  [`${base}/connectors`, "GET"],
  [`${base}/environment-variables`, "GET"],
  [`${base}/workflows`, "GET"],
  [`/inbox?workspace=${workspace.slug}`, "GET"],
];

async function mcpClient(as) {
  const { token } = await api("/api-keys", { as, method: "POST", body: { name: "Test" }, status: 201 });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
  );
  return async (name, input) => {
    const result = await client.callTool({ name, arguments: input });
    return { isError: !!result.isError, text: result.content.map((part) => part.text ?? "").join("\n") };
  };
}

/** Reads an event stream until `text` arrives, or it ends. */
function follow(response) {
  let seen = "";
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const ended = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return seen;
      seen += value;
    }
  })();
  return { ended, seen: () => seen, cancel: () => reader.cancel() };
}

const within = (promise, ms, what) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms))),
  ]).finally(() => clearTimeout(timer));
};

test("someone outside gets a 404 for everything in the organization", async () => {
  const team = await setUp();
  const outsider = await signUp("Outsider");
  await createWorkspace(outsider);
  for (const [path, method, body] of requestsFor(team)) {
    const refused = await call(path, { as: outsider, method, body });
    assert.equal(refused.status, 404, `${method} ${path}: ${await refused.text()}`);
    // By its id too.
    const byId = path.replace(team.workspace.slug, team.workspace.id);
    assert.equal((await call(byId, { as: outsider, method, body })).status, 404, byId);
  }
  // As for a workspace that doesn't exist, word for word.
  const unknown = await api("/workspaces/no-such-workspace/tasks", { as: outsider, status: 404 });
  assert.deepEqual(await api(`${team.base}/tasks`, { as: outsider, status: 404 }), unknown);

  const own = `/organizations/${team.organization.id}`;
  await api(own, { as: outsider, status: 404 });
  await api(own, { as: outsider, method: "PATCH", body: { name: "Mine" }, status: 404 });
  await api(own, { as: outsider, method: "DELETE", status: 404 });
  await api(`${own}/users?query=a`, { as: outsider, status: 404 });
  await api(`${own}/members`, { as: outsider, method: "POST", body: { userId: outsider.id }, status: 404 });
  await api(`${own}/members/${team.member.id}`, { as: outsider, method: "DELETE", status: 404 });
  await api("/workspaces", {
    as: outsider,
    method: "POST",
    body: { name: "Intruder", organizationId: team.organization.id },
    status: 404,
  });

  // An MCP client acts as its user.
  const tool = await mcpClient(outsider);
  assert.ok(!(await tool("list_workspaces", {})).text.includes(team.workspace.id));
  for (const [name, input, message = /Workspace not found/] of [
    ["list_tasks", {}],
    ["list_sessions", {}],
    ["get_task", { task: team.task.id }, /Task not found/],
    ["get_session", { session_id: team.session.id }, /Session not found/],
  ]) {
    const answer = await tool(name, { workspace: team.workspace.slug, ...input });
    assert.ok(answer.isError, `${name}: ${answer.text}`);
    assert.match(answer.text, message, name);
  }
});

test("someone removed loses access at once, open event streams included", async () => {
  const team = await setUp();
  const { admin, member, organization, base, session } = team;
  for (const [path, method, body] of requestsFor(team)) {
    if (method !== "GET" || path.endsWith("/events")) continue;
    const allowed = await call(path, { as: member, method, body });
    // Connectors, variables and so on are for members too; nothing is hidden from them.
    assert.notEqual(allowed.status, 404, path);
  }
  const events = (as) => call(`/sessions/${session.id}/events`, { as });
  const stream = follow(await events(member));
  const tool = await mcpClient(member);
  assert.ok(!(await tool("list_tasks", { workspace: team.workspace.slug })).isError);

  const path = `/organizations/${organization.id}/members/${member.id}`;
  await api(path, { as: admin, method: "DELETE", status: 204 });
  assert.match(await within(stream.ended, 2_000, "Ending the stream"), /event: gone/);
  for (const [path, method, body] of requestsFor(team)) {
    assert.equal((await call(path, { as: member, method, body })).status, 404, `${method} ${path}`);
  }
  assert.ok((await tool("list_tasks", { workspace: team.workspace.slug })).isError);
  assert.deepEqual((await api("/workspaces", { as: member })).workspaces, []);

  // They get it all back when they are added again: their session is still theirs.
  await add(admin, organization, member);
  await api(`/sessions/${session.id}`, { as: member });

  // Moving the workspace away does the same, and a role change does not.
  const again = follow(await events(member));
  await api(path, { as: admin, method: "PATCH", body: { role: "admin" } });
  await api(path, { as: admin, method: "PATCH", body: { role: "member" } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.doesNotMatch(again.seen(), /event: gone/);
  const other = await createOrganization(admin, "Elsewhere");
  await api(base, { as: admin, method: "PATCH", body: { organizationId: other.id } });
  assert.match(await within(again.ended, 2_000, "Ending the stream"), /event: gone/);
  const { isWatched } = await import("../src/server/signals.ts");
  assert.equal(isWatched(`access:${member.id}`), false);
});

test("a workflow handed to someone who is removed is withdrawn", async () => {
  const { admin, member, organization, workspace } = await setUp();
  const id = randomUUID();
  await sql`insert into workflows (id, workspace_id, name, graph, executor_id, handover_to_id, handover_requested_at)
    values (${id}, ${workspace.id}, 'W', '{}', ${admin.id}, ${member.id}, now())`;
  await api(`/organizations/${organization.id}/members/${member.id}`, { as: admin, method: "DELETE", status: 204 });
  const [workflow] = await sql`select handover_to_id, handover_requested_at from workflows where id = ${id}`;
  assert.deepEqual(workflow, { handover_to_id: null, handover_requested_at: null });
});

test("admins leaving together leave one behind", async () => {
  for (const change of [{ method: "DELETE" }, { method: "PATCH", body: { role: "member" } }]) {
    const admins = await Promise.all(["A", "B", "C", "D"].map(signUp));
    const organization = await createOrganization(admins[0], "Crowded");
    for (const admin of admins.slice(1)) await add(admins[0], organization, admin, "admin");
    const answers = await Promise.all(
      admins.map((admin) => call(`/organizations/${organization.id}/members/${admin.id}`, { as: admin, ...change }))
    );
    const statuses = answers.map((response) => response.status);
    assert.equal(statuses.filter((status) => status === 409).length, 1, String(statuses));
    const left = await sql`
      select 1 from organization_members where organization_id = ${organization.id} and role = 'admin'`;
    assert.equal(left.length, 1);
  }
});

test("deleting accounts together never leaves an organization without an admin", async () => {
  const operator = await signUp("Operator");
  await sql`update users set server_admin = true where id = ${operator.id}`;
  const [first, second, last] = await Promise.all(["First", "Second", "Last"].map(signUp));
  const organization = await createOrganization(first, "Shrinking");
  await add(first, organization, second, "admin");
  await add(first, organization, last);
  const workspace = await createWorkspace(first, organization.id);
  const remove = (person) => call(`/users/${person.id}`, { as: operator, method: "DELETE" });

  const answers = await Promise.all([first, second].map(remove));
  assert.deepEqual(answers.map((response) => response.status), [200, 200]);
  const promoted = (await Promise.all(answers.map((response) => response.json()))).flatMap((body) => body.promotedAdmins);
  assert.deepEqual(promoted, [{ organization: "Shrinking", user: "Last" }]);
  assert.equal((await api("/workspaces", { as: last })).workspaces[0].role, "admin");

  // Alone in it now: someone added while the account is deleted either keeps
  // the organization alive as its admin, or finds it gone.
  const joiner = await signUp("Joiner");
  const [added, deleted] = await Promise.all([
    call(`/organizations/${organization.id}/members`, {
      as: last,
      method: "POST",
      body: { userId: joiner.id },
    }),
    remove(last),
  ]);
  assert.equal(deleted.status, 200);
  const members = await sql`select user_id, role from organization_members where organization_id = ${organization.id}`;
  if (added.status === 201) {
    assert.deepEqual(members, Object.assign([{ user_id: joiner.id, role: "admin" }], { count: 1 }));
  } else {
    assert.ok([401, 404].includes(added.status), String(added.status));
    assert.equal(members.length, 0);
    assert.equal((await sql`select 1 from workspaces where id = ${workspace.id}`).length, 0);
    assert.equal((await sql`select 1 from organizations where id = ${organization.id}`).length, 0);
  }
});

test("two first requests of someone without an organization make one", async () => {
  const [leaver, heir] = [await signUp("Leaver"), await signUp("Heir")];
  const { organizations: [own] } = await api("/organizations", { as: leaver });
  await add(leaver, own, heir, "admin");
  await api(`/organizations/${own.id}/members/${leaver.id}`, { as: heir, method: "DELETE", status: 204 });
  const lists = await Promise.all(Array.from({ length: 5 }, () => api("/organizations", { as: leaver })));
  assert.deepEqual(new Set(lists.map(({ organizations }) => organizations.map(({ id }) => id).join())).size, 1);
  assert.equal(lists[0].organizations.length, 1);
});

test("a deleted account's event streams end", async () => {
  const { admin, member, base, session } = await setUp();
  await sql`update users set server_admin = true where id = ${admin.id}`;
  const stream = follow(await call(`/sessions/${session.id}/events`, { as: member }));
  await api(`/users/${member.id}`, { as: admin, method: "DELETE" });
  assert.match(await within(stream.ended, 2_000, "Ending the stream"), /event: gone/);
});
