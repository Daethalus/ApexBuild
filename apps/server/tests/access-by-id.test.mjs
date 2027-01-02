// Who may call the routes that name a session, a task, a run or a file by its
// id alone (docs/architecture.md, 11.4). The tables below have a row for every
// one of them: a new route without one fails the first test.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { inspect } from "node:util";

const { baseUrl } = await startTestServer();

const headersOf = (as) => (as?.key ? { Authorization: `Bearer ${as.key}` } : as ? { Cookie: as.cookie } : {});

/** `fetch`, whose failure says for which request and why: its own message is only "fetch failed". */
const request = (path, options) =>
  fetch(new URL(`/api${path}`, baseUrl), options).catch((cause) => {
    const why = inspect(cause.cause ?? cause);
    throw new Error(`${options.method ?? "GET"} ${path} got no answer: ${why}`, { cause });
  });

/** A request; the answer's status and text. An event stream is closed right away. */
async function call(path, { as, method = "GET", body, raw } = {}) {
  const response = await request(path, {
    method,
    headers: { "Content-Type": raw ? "text/plain" : "application/json", ...headersOf(as) },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
    await response.body.cancel();
    return { status: response.status, text: "" };
  }
  return { status: response.status, text: await response.text() };
}

async function api(path, { status = 200, ...options } = {}) {
  const answer = await call(path, options);
  assert.equal(answer.status, status, `${options.method ?? "GET"} ${path}: ${answer.text}`);
  return answer.text ? JSON.parse(answer.text) : undefined;
}

async function signUp(name) {
  const response = await fetch(new URL("/api/auth/register", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `by-id-${randomUUID()}@example.com`, password: "test-password-123", name }),
  });
  assert.equal(response.status, 201);
  const { user } = await response.json();
  return { name, id: user.id, cookie: response.headers.getSetCookie()[0].split(";")[0] };
}

/** One workspace and everybody around it. `owner` has the sessions and is the tasks' assignee. */
const team = await (async () => {
  const [admin, owner, colleague, removed, stranger] = await Promise.all(
    ["Admin", "Owner", "Colleague", "Removed", "Stranger"].map(signUp)
  );
  const { organization } = await api("/organizations", { as: admin, method: "POST", body: { name: "Team" }, status: 201 });
  const { workspace } = await api("/workspaces", {
    as: admin,
    method: "POST",
    body: { name: "By id", organizationId: organization.id },
    status: 201,
  });
  const members = `/organizations/${organization.id}/members`;
  for (const person of [owner, colleague, removed]) {
    await api(members, { as: admin, method: "POST", body: { userId: person.id, role: "member" }, status: 201 });
    await api(`/workspaces/${workspace.slug}/agents`, {
      as: person,
      method: "POST",
      body: { name: "Manager", role: "manager", instructions: "Test.", runtimes: [{ runtime: "scripted", model: "scripted" }] },
      status: 201,
    });
  }
  const key = async (as) => (await api("/api-keys", { as, method: "POST", body: { name: "Test" }, status: 201 })).token;
  // What someone made before they were removed stays; they can no longer reach it.
  await api(`${members}/${removed.id}`, { as: admin, method: "DELETE", status: 204 });
  return {
    admin,
    owner,
    colleague,
    removed,
    stranger,
    ownerKey: { name: "Owner's API key", id: owner.id, key: await key(owner) },
    strangerKey: { name: "Stranger's API key", id: stranger.id, key: await key(stranger) },
    organization,
    workspace,
  };
})();

// --- What the requests are about ------------------------------------------

async function insertSession(kind, { userId = team.owner.id, workspaceId = team.workspace.id, parentId = null, taskId = null } = {}) {
  const [row] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, parent_session_id, task_id)
    values (${workspaceId}, ${userId}, ${`A ${kind}`}, ${kind}, ${parentId}, ${taskId})
    returning id`;
  return row.id;
}

async function insertRun(sessionId, status = "completed") {
  const id = `run-${randomUUID()}`;
  await sql`
    insert into runs (id, session_id, status, assignment, lease_expires_at)
    values (${id}, ${sessionId}, ${status}, ${sql.json({ role: "manager", agent: { id: randomUUID(), name: "M" } })}, ${Date.now() + 600_000})`;
  return id;
}

let taskNumber = 1_000;
async function insertTask({ assigneeId = team.owner.id, workspaceId = team.workspace.id } = {}) {
  const [row] = await sql`
    insert into tasks (workspace_id, number, title, assignee_user_id)
    values (${workspaceId}, ${taskNumber++}, 'A task', ${assigneeId})
    returning id`;
  return row.id;
}

/** An uploaded file, moved to the session. */
async function insertFile(sessionId) {
  const upload = `/sessions/${await insertSession("chat")}/files?name=a.txt`;
  const { file } = await api(upload, { as: team.owner, method: "POST", raw: "secret", status: 201 });
  await sql`update files set session_id = ${sessionId} where id = ${file.id}`;
  return file.id;
}

/** A subagent of the session, with an active run. */
async function insertSubagent(parentId) {
  const sessionId = await insertSession("subagent", { parentId });
  const runId = await insertRun(sessionId, "queued");
  const [row] = await sql`
    insert into subagents (workspace_id, parent_session_id, session_id, batch_id, agent_id, agent_name, title, prompt, run_id)
    values (${team.workspace.id}, ${parentId}, ${sessionId}, ${randomUUID()}, ${randomUUID()}, 'W', 'Part', 'Do it', ${runId})
    returning id`;
  return { id: row.id, sessionId };
}

/**
 * Every kind of session there is, each with an owner. `anchorless` and
 * `left` are director sessions too: of someone with no workspace, and one
 * whose owner is no longer in the workspace it was started from.
 */
const KINDS = {
  chat: (userId) => insertSession("chat", { userId }),
  director: (userId) => insertSession("director", { userId }),
  anchorless: (userId) => insertSession("director", { userId, workspaceId: null }),
  left: async (userId) => {
    const [workspace] = await sql`insert into workspaces (name, slug) values ('Left', ${`left-${randomUUID()}`}) returning id`;
    return insertSession("director", { userId, workspaceId: workspace.id });
  },
  task: async (userId) => insertSession("task", { userId, taskId: await insertTask({ assigneeId: userId }) }),
  subagent: async (userId) =>
    insertSession("subagent", { userId, parentId: await insertSession("chat", { userId }) }),
  taskSubagent: async (userId) =>
    insertSession("subagent", {
      userId,
      parentId: await insertSession("task", { userId, taskId: await insertTask({ assigneeId: userId }) }),
    }),
  workflow: (userId) => insertSession("workflow", { userId }),
  workflowSubagent: async (userId) =>
    insertSession("subagent", { userId, parentId: await insertSession("workflow", { userId }) }),
};

/** A new session of the kind, with something for the route `key` to work on. */
async function newSession(kind, { userId = team.owner.id, key = "" } = {}) {
  const id = await KINDS[kind](userId);
  const messageId = `msg-${randomUUID()}`;
  const queue = key.includes(":messageId");
  const runId = await insertRun(id, queue ? "running" : "completed");
  if (queue) {
    // Behind a working run: the server starts what waits in an idle session.
    const run = { id: runId, status: "running", agentId: randomUUID(), trigger: "user" };
    await sql`update sessions set active_run = ${sql.json(run)} where id = ${id}`;
    await sql`insert into queued_messages (session_id, message_id, text) values (${id}, ${messageId}, 'Later')`;
  }
  const child = ["chat", "task", "workflow"].includes(kind) ? (await insertSubagent(id)).id : randomUUID();
  return { id, messageId, subId: child, runId, fileId: await insertFile(id) };
}

/** What a refused request must leave as it was. */
const stateOf = async ({ id }) =>
  JSON.stringify([
    await sql`select * from sessions where id = ${id}`,
    await sql`select * from runs where session_id = ${id}`,
    await sql`select id from files where session_id = ${id}`,
    await sql`select id from messages where session_id = ${id}`,
    await sql`select id, steer_run_id from queued_messages where session_id = ${id}`,
    await sql`select id, delivery from subagents where parent_session_id = ${id}`,
  ]);

// --- The rules ------------------------------------------------------------

const everyKind = (value) => Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, value]));
const directors = (value) => ({ director: value, anchorless: value, left: value });
const transcripts = (value) => ({ subagent: value, taskSubagent: value, workflowSubagent: value });
/** What every member of the workspace reads; the rest is its owner's alone. */
const SHARED = ["task", "taskSubagent", "workflow", "workflowSubagent"];
const shared = (value) => Object.fromEntries(SHARED.map((kind) => [kind, value]));

/**
 * The routes of a session, a run and a file. `owner` is the answer to the
 * owner (a task's assignee) by kind of session, `member` the one to another
 * member of the workspace for the kinds they may read; for the others it is
 * the 404 of an id that doesn't exist, as it is for anyone outside the
 * workspace. `missing` is that 404's text.
 */
const SESSION_ROUTES = {
  "GET /api/sessions/:id": { owner: everyKind(200), member: shared(200) },
  "PATCH /api/sessions/:id": {
    body: { pinned: true },
    owner: { chat: 204, ...directors(204), task: 409, workflow: 409, ...transcripts(409) },
    member: shared(404),
  },
  "DELETE /api/sessions/:id": {
    owner: { chat: 204, ...directors(204), task: 409, workflow: 409, ...transcripts(409) },
    member: shared(404),
  },
  "GET /api/sessions/:id/events": { owner: everyKind(200), member: shared(200) },
  "GET /api/sessions/:id/progress": { owner: everyKind(200), member: shared(200) },
  "POST /api/sessions/:id/files": {
    query: "?name=a.txt",
    raw: "text",
    owner: { chat: 201, ...directors(409), task: 201, workflow: 201, ...transcripts(409) },
    member: shared(404),
  },
  // There is no repository, which only someone who may open one is told.
  "POST /api/sessions/:id/pull-requests": {
    owner: { chat: 400, ...directors(409), task: 400, workflow: 400, ...transcripts(409) },
    member: shared(404),
  },
  "POST /api/sessions/:id/pull-requests/merge": {
    owner: { chat: 400, ...directors(409), task: 400, workflow: 400, ...transcripts(409) },
    member: shared(404),
  },
  "DELETE /api/sessions/:id/queue/:messageId": {
    owner: { chat: 204, ...directors(409), task: 204, workflow: 204, ...transcripts(404) },
    member: shared(404),
  },
  "POST /api/sessions/:id/queue/:messageId": {
    owner: { chat: 202, ...directors(409), task: 202, workflow: 202, ...transcripts(404) },
    member: shared(404),
  },
  "POST /api/sessions/:id/runs": {
    body: { message: "Hello" },
    owner: { chat: 202, ...directors(202), task: 202, workflow: 202, ...transcripts(409) },
    member: { ...shared(404), task: 403 },
  },
  "POST /api/sessions/:id/stop": {
    owner: { chat: 202, ...directors(202), task: 202, workflow: 202, ...transcripts(404) },
    member: shared(404),
  },
  "POST /api/sessions/:id/subagents/:subId/cancel": {
    owner: { chat: 202, ...directors(409), task: 202, workflow: 202, ...transcripts(404) },
    member: shared(404),
  },
  "POST /api/runs/:runId/cancel": { missing: "Run not found", owner: everyKind(202), member: shared(404) },
  // Only a workspace's sessions have files.
  "GET /api/files/:fileId": {
    missing: "File not found",
    owner: { chat: 200, task: 200, workflow: 200, ...transcripts(200) },
    member: shared(200),
  },
};

/** The routes of a task, by who asks. Everyone outside the workspace gets the 404. */
const TASK_ROUTES = {
  "GET /api/tasks/:id": { assignee: 200, member: 200 },
  "PATCH /api/tasks/:id": { body: { title: "Renamed" }, assignee: 200, member: 200 },
  "DELETE /api/tasks/:id": { assignee: 204, member: 204 },
  "POST /api/tasks/:id/comments": { body: { body: "Hi" }, assignee: 201, member: 201 },
  "DELETE /api/tasks/:id/comments/:commentId": { assignee: 204, member: 204 },
  "POST /api/tasks/:id/session": { assignee: 202, member: 403 },
};

/** The routes that name nothing: signed in is enough, and the answer is about the caller's own. */
const ACCOUNT_ROUTES = {
  "GET /api/sessions": { status: 200 },
  "POST /api/sessions": { body: { kind: "director" }, status: 201 },
  "POST /api/sessions/bulk": { body: { action: "archive", ids: [] }, status: 200 },
  "GET /api/tasks": { status: 200 },
};

/** A table's row as a request about `ids`. */
function requestOf(key, { query = "", body, raw }, ids) {
  const [method, path] = key.split(" ");
  const filled = path.replace(/:(\w+)/g, (_, name) => {
    assert.ok(ids[name], `${key} needs ${name}`);
    return ids[name];
  });
  return [`${filled.slice("/api".length)}${query}`, { method, body, raw }];
}

const ask = (key, rule, ids, as) => {
  const [path, options] = requestOf(key, rule, ids);
  return call(path, { ...options, as });
};

test("every route by id has a rule", async () => {
  const { routes } = await import("../src/routes/index.ts");
  const names = { runs: "runId", files: "fileId" };
  const found = routes
    .filter(([path]) => /^\/api\/(sessions|tasks|runs|files)(\/|$)/.test(path))
    .flatMap(([path, module]) => {
      const named = path.replace(/^\/api\/(runs|files)\/:id/, (_, area) => `/api/${area}/:${names[area]}`);
      return Object.keys(module).map((method) => `${method} ${named}`);
    });
  const ruled = [SESSION_ROUTES, TASK_ROUTES, ACCOUNT_ROUTES].flatMap((table) => Object.keys(table));
  assert.deepEqual(found.sort(), ruled.sort());
  // Nothing answers them under a workspace or the director, past the table.
  const elsewhere = routes
    .map(([path]) => path)
    .filter((path) => /^\/api\/(director\/|workspaces\/:\w+\/(sessions|runs|files|inbox|tasks\/:))/.test(path));
  assert.deepEqual(elsewhere, []);
});

for (const [key, rule] of Object.entries(SESSION_ROUTES)) {
  test(key, async () => {
    const { owner, ownerKey, colleague, admin, stranger, strangerKey, removed } = team;
    const missing = JSON.stringify({ error: rule.missing ?? "Session not found" });

    // Ids of nothing, uuid or not: what everything hidden has to look like.
    for (const unknown of [randomUUID(), "nope"]) {
      const ids = { id: unknown, runId: unknown, fileId: unknown, messageId: "msg-1", subId: randomUUID() };
      assert.deepEqual(await ask(key, rule, ids, owner), { status: 404, text: missing }, unknown);
      assert.equal((await ask(key, rule, ids, null)).status, 401);
    }

    for (const kind of Object.keys(rule.owner)) {
      const target = await newSession(kind, { key });
      const before = await stateOf(target);
      assert.equal((await ask(key, rule, target, null)).status, 401, `${kind}: signed out`);
      const hidden = [stranger, strangerKey, removed];
      if (!SHARED.includes(kind)) hidden.push(colleague, admin);
      for (const as of hidden) {
        assert.deepEqual(await ask(key, rule, target, as), { status: 404, text: missing }, `${kind}: ${as.name}`);
      }
      assert.equal(await stateOf(target), before, `${kind}: a refused request changes nothing`);

      if (SHARED.includes(kind)) {
        for (const as of [colleague, admin]) {
          const answer = await ask(key, rule, target, as);
          assert.equal(answer.status, rule.member[kind], `${kind}: ${as.name}: ${answer.text}`);
        }
        assert.equal(await stateOf(target), before, `${kind}: a member who only reads changes nothing`);
      }

      for (const [as, own] of [[owner, target], [ownerKey, await newSession(kind, { key })]]) {
        const unchanged = await stateOf(own);
        const answer = await ask(key, rule, own, as);
        assert.equal(answer.status, rule.owner[kind], `${kind}: ${as.name}: ${answer.text}`);
        if (answer.status >= 400) assert.equal(await stateOf(own), unchanged, `${kind}: refused to ${as.name}`);
      }
    }

    // What someone made in a workspace they are no longer in is hidden from
    // them too. Their director sessions aren't.
    for (const kind of Object.keys(rule.owner)) {
      const left = await newSession(kind, { userId: removed.id, key });
      const answer = await ask(key, rule, left, removed);
      if (kind in directors()) assert.equal(answer.status, rule.owner[kind], `${kind}: ${answer.text}`);
      else assert.deepEqual(answer, { status: 404, text: missing }, `${kind} of someone removed`);
    }
  });
}

for (const [key, rule] of Object.entries(TASK_ROUTES)) {
  test(key, async () => {
    const { owner, ownerKey, colleague, stranger, strangerKey, removed } = team;
    const missing = JSON.stringify({ error: "Task not found" });
    const newTask = async () => {
      const id = await insertTask();
      const { comment } = await api(`/tasks/${id}/comments`, { as: owner, method: "POST", body: { body: "One" }, status: 201 });
      return { id, commentId: comment.id };
    };
    for (const unknown of [randomUUID(), "nope"]) {
      const ids = { id: unknown, commentId: randomUUID() };
      assert.deepEqual(await ask(key, rule, ids, owner), { status: 404, text: missing });
    }
    const target = await newTask();
    const state = async () =>
      JSON.stringify([
        await sql`select * from tasks where id = ${target.id}`,
        await sql`select id from task_activity where task_id = ${target.id}`,
        await sql`select id from sessions where task_id = ${target.id}`,
      ]);
    const before = await state();
    assert.equal((await ask(key, rule, target, null)).status, 401);
    for (const as of [stranger, strangerKey, removed]) {
      assert.deepEqual(await ask(key, rule, target, as), { status: 404, text: missing }, as.name);
    }
    assert.equal(await state(), before);
    for (const [as, status] of [[owner, rule.assignee], [ownerKey, rule.assignee], [colleague, rule.member]]) {
      const answer = await ask(key, rule, await newTask(), as);
      assert.equal(answer.status, status, `${as.name}: ${answer.text}`);
    }
    // Being the assignee is no way back in.
    const own = await insertTask({ assigneeId: removed.id });
    assert.deepEqual(await ask(key, rule, { ...target, id: own }, removed), { status: 404, text: missing });
  });
}

for (const [key, rule] of Object.entries(ACCOUNT_ROUTES)) {
  test(key, async () => {
    assert.equal((await ask(key, rule, {}, null)).status, 401);
    for (const as of [team.stranger, team.strangerKey]) {
      assert.equal((await ask(key, rule, {}, as)).status, rule.status, as.name);
    }
  });
}

test("a workflow's conversation says who only reads it", async () => {
  const { id } = await newSession("workflow");
  const readOnly = async (as) => (await api(`/sessions/${id}`, { as })).session.readOnly;
  assert.equal(await readOnly(team.owner), undefined);
  assert.equal(await readOnly(team.colleague), true);
  assert.equal(await readOnly(team.admin), true);
});

test("a director session never says which workspace it is anchored to", async () => {
  const { owner, workspace } = team;
  const { session } = await api("/sessions", { as: owner, method: "POST", body: { kind: "director" }, status: 201 });
  const [row] = await sql`select workspace_id from sessions where id = ${session.id}`;
  assert.equal(row.workspace_id, workspace.id);
  const listed = (await api("/sessions", { as: owner })).sessions.find(({ id }) => id === session.id);
  const { session: detail } = await api(`/sessions/${session.id}`, { as: owner });
  const { progress } = await api(`/sessions/${session.id}/progress`, { as: owner });
  for (const answer of [session, listed, detail]) assert.equal(answer.workspace, null);
  for (const answer of [session, listed, detail, progress]) {
    const text = JSON.stringify(answer);
    for (const secret of [workspace.id, workspace.slug, workspace.name]) assert.ok(!text.includes(secret), text);
  }
});

test("a bulk request changes the caller's own sessions and nothing else", async () => {
  const { owner, colleague, removed } = team;
  for (const action of ["archive", "delete"]) {
    const { workspace: second } = await api("/workspaces", { as: owner, method: "POST", body: { name: "Second" }, status: 201 });
    const own = [
      await KINDS.chat(owner.id),
      await insertSession("chat", { workspaceId: second.id }),
      await KINDS.director(owner.id),
      await KINDS.anchorless(owner.id),
      await KINDS.left(owner.id),
    ];
    const others = [
      await KINDS.chat(colleague.id),
      await KINDS.director(colleague.id),
      await KINDS.task(owner.id),
      await KINDS.subagent(owner.id),
      await KINDS.workflow(owner.id),
    ];
    const snapshot = async () => JSON.stringify(await Promise.all(others.map((id) => stateOf({ id }))));
    const before = await snapshot();
    const answer = await api("/sessions/bulk", {
      as: owner,
      method: "POST",
      body: { action, ids: [...others, ...own, own[0], randomUUID(), "nope"] },
    });
    assert.deepEqual(answer, { count: own.length }, action);
    assert.equal(await snapshot(), before);
    const left = await sql`select archived_at from sessions where id in ${sql(own)}`;
    if (action === "delete") assert.equal(left.length, 0);
    else assert.ok(left.length === own.length && left.every((row) => row.archived_at));
    // A chat in a workspace they were removed from is out of reach.
    const lost = await KINDS.chat(removed.id);
    assert.deepEqual(await api("/sessions/bulk", { as: removed, method: "POST", body: { action, ids: [lost] } }), { count: 0 });
  }
  for (const body of [null, {}, { action: "pin", ids: [] }, { action: "archive", ids: "x" }, { action: "archive", ids: [1] }]) {
    await api("/sessions/bulk", { as: owner, method: "POST", body, status: 400 });
  }
  const many = Array.from({ length: 501 }, () => randomUUID());
  await api("/sessions/bulk", { as: owner, method: "POST", body: { action: "archive", ids: many }, status: 400 });
});

/** Reads an event stream until it ends or says something that matches. */
function follow(path, as) {
  const closing = new AbortController();
  let seen = "";
  const opened = fetch(new URL(`/api${path}`, baseUrl), { headers: headersOf(as), signal: closing.signal });
  const ended = opened.then(async (response) => {
    assert.equal(response.status, 200);
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) seen += chunk;
    return seen;
  });
  ended.catch(() => {});
  return { opened, ended, seen: () => seen, close: () => closing.abort() };
}

const within = (promise, ms = 3_000) => {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`took over ${ms} ms`)), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

test("losing the workspace ends the event streams of its sessions, and not the director's", async () => {
  const { admin, organization, workspace } = team;
  const person = await signUp("Leaver");
  const members = `/organizations/${organization.id}/members`;
  await api(members, { as: admin, method: "POST", body: { userId: person.id, role: "member" }, status: 201 });
  // Anchored to the workspace they are about to lose.
  const director = await insertSession("director", { userId: person.id });
  const ids = [await KINDS.chat(person.id), await KINDS.task(team.owner.id), await KINDS.workflow(team.owner.id)];
  const streams = ids.map((id) => follow(`/sessions/${id}/events`, person));
  const own = follow(`/sessions/${director}/events`, person);
  await Promise.all([...streams, own].map(({ opened }) => opened));
  await new Promise((resolve) => setTimeout(resolve, 100));

  await api(`${members}/${person.id}`, { as: admin, method: "DELETE", status: 204 });
  for (const { ended } of streams) assert.match(await within(ended), /event: gone/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.doesNotMatch(own.seen(), /event: gone/);

  // The session goes on without its anchor, so nothing of the workspace is left to it.
  const [row] = await sql`select workspace_id from sessions where id = ${director}`;
  assert.equal(row.workspace_id, null);
  await api(`/sessions/${director}`, { as: person, method: "PATCH", body: { autonomy: "automatic" }, status: 204 });
  await api(`/sessions/${director}/runs`, { as: person, method: "POST", body: { message: "Hello" }, status: 202 });
  await within(
    (async () => {
      while (!/autonomy-updated[\s\S]*message-added/.test(own.seen())) await new Promise((resolve) => setTimeout(resolve, 20));
    })()
  );
  // Deleting it ends the stream.
  await api(`/sessions/${director}`, { as: person, method: "DELETE", status: 204 });
  assert.match(await within(own.ended), /event: gone/);
  assert.equal((await sql`select 1 from workspaces where id = ${workspace.id}`).length, 1);
});

test("a deleted account's director streams end", async () => {
  const [operator, person] = [await signUp("Operator"), await signUp("Deleted")];
  await sql`update users set server_admin = true where id = ${operator.id}`;
  const stream = follow(`/sessions/${await KINDS.anchorless(person.id)}/events`, person);
  await stream.opened;
  await new Promise((resolve) => setTimeout(resolve, 100));
  await api(`/users/${person.id}`, { as: operator, method: "DELETE" });
  assert.match(await within(stream.ended), /event: gone/);
});
