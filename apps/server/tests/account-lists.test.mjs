// Sessions and tasks across workspaces (docs/architecture.md, 11.4): what the
// account's lists hold, creating and changing a session by its id, and that
// the addresses under a workspace still answer. Who may call what is in
// access-by-id.test.mjs.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

process.env.APEX_LAUNCH_TOKEN = "launch";
const { baseUrl } = await startTestServer();

async function api(path, { as, method = "GET", body, raw, status = 200 } = {}) {
  const response = await fetch(new URL(`/api${path}`, baseUrl), {
    method,
    headers: { "Content-Type": raw ? "text/plain" : "application/json", ...(as && { Cookie: as.cookie }) },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function signUp() {
  const response = await fetch(new URL("/api/auth/register", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `lists-${randomUUID()}@example.com`, password: "test-password-123", name: "Lister" }),
  });
  const { user } = await response.json();
  return { id: user.id, cookie: response.headers.getSetCookie()[0].split(";")[0] };
}

const newWorkspace = async (as, name) =>
  (await api("/workspaces", { as, method: "POST", body: { name }, status: 201 })).workspace;
const create = async (as, body) => (await api("/sessions", { as, method: "POST", body, status: 201 })).session;
const patch = (as, id, body, status = 204) => api(`/sessions/${id}`, { as, method: "PATCH", body, status });
const ids = async (as, query = "") => (await api(`/sessions${query}`, { as })).sessions.map(({ id }) => id);
const ref = ({ id, name, slug }) => ({ id, name, slug });

/** Someone with a chat in each of two workspaces and a director session, oldest change first. */
async function setup() {
  const as = await signUp();
  const one = await newWorkspace(as, "One");
  const two = await newWorkspace(as, "Two");
  const chatOne = await create(as, { workspace: one.slug, title: "First" });
  const chatTwo = await create(as, { kind: "chat", workspace: two.id });
  const director = await create(as, { kind: "director", autonomy: "automatic" });
  for (const [index, { id }] of [chatOne, chatTwo, director].entries()) {
    await sql`update sessions set updated_at = ${1_000 + index} where id = ${id}`;
  }
  return { as, one, two, chatOne, chatTwo, director };
}

test("the list has the caller's chats of every workspace and director sessions, by last change", async () => {
  const { as, one, two, chatOne, chatTwo, director } = await setup();
  assert.deepEqual([chatOne.kind, chatOne.title, chatOne.workspace], ["chat", "First", ref(one)]);
  assert.deepEqual(chatTwo.workspace, ref(two));
  assert.deepEqual([director.kind, director.workspace, director.autonomy], ["director", null, "automatic"]);

  const { sessions } = await api("/sessions", { as });
  assert.deepEqual(sessions.map(({ id }) => id), [director.id, chatTwo.id, chatOne.id]);
  assert.deepEqual(sessions.map(({ workspace }) => workspace), [null, ref(two), ref(one)]);
  assert.deepEqual(sessions.map(({ autonomy }) => autonomy)[0], "automatic");

  // Pinning says so without changing the order.
  await patch(as, chatOne.id, { pinned: true });
  const after = (await api("/sessions", { as })).sessions;
  assert.deepEqual(after.map(({ id }) => id), [director.id, chatTwo.id, chatOne.id]);
  assert.deepEqual(after.map(({ pinnedAt }) => Boolean(pinnedAt)), [false, false, true]);

  // Transcripts and task conversations are no sessions of this list.
  for (const kind of ["subagent", "workflow", "task"]) {
    await sql`insert into sessions (workspace_id, user_id, title, kind) values (${one.id}, ${as.id}, 'Other', ${kind})`;
  }
  assert.equal((await ids(as)).length, 3);
});

test("`workspace` narrows the list", async () => {
  const { as, one, two, chatOne, chatTwo, director } = await setup();
  assert.deepEqual(await ids(as, `?workspace=${one.slug}`), [chatOne.id]);
  assert.deepEqual(await ids(as, `?workspace=${two.id}`), [chatTwo.id]);
  assert.deepEqual(await ids(as, "?workspace=director"), [director.id]);
  await api("/sessions?workspace=no-such", { as, status: 404 });
  const other = await setup();
  await api(`/sessions?workspace=${other.one.slug}`, { as, status: 404 });
});

test("archived sessions have a list of their own, last archived first", async () => {
  const { as, one, chatOne, chatTwo, director } = await setup();
  for (const [index, { id }] of [chatTwo, director, chatOne].entries()) {
    await patch(as, id, { archived: true });
    await sql`update sessions set archived_at = ${2_000 + index} where id = ${id}`;
  }
  assert.deepEqual(await ids(as), []);
  assert.deepEqual(await ids(as, "?archived=false"), []);
  assert.deepEqual(await ids(as, "?archived=true"), [chatOne.id, director.id, chatTwo.id]);
  assert.deepEqual(await ids(as, `?archived=true&workspace=${one.slug}`), [chatOne.id]);
  assert.deepEqual(await ids(as, "?archived=true&workspace=director"), [director.id]);
  await patch(as, director.id, { archived: false });
  assert.deepEqual(await ids(as), [director.id]);
  await api("/sessions?archived=only", { as, status: 400 });
});

test("`limit` gives the first ones and how many there are", async () => {
  const { as, one, chatOne, chatTwo, director } = await setup();
  await patch(as, chatOne.id, { pinned: true });
  const list = async (query) => {
    const { sessions, total } = await api(`/sessions?${query}`, { as });
    return [sessions.map(({ id }) => id), total];
  };
  assert.deepEqual(await list("limit=2"), [[director.id, chatTwo.id], 3]);
  assert.deepEqual(await list("limit=50"), [[director.id, chatTwo.id, chatOne.id], 3]);
  assert.deepEqual(await list(`limit=1&workspace=${one.slug}`), [[chatOne.id], 1]);
  assert.deepEqual(await list("limit=1&workspace=director"), [[director.id], 1]);
  await patch(as, director.id, { archived: true });
  assert.deepEqual(await list("limit=1"), [[chatTwo.id], 2]);
  assert.deepEqual(await list("limit=1&archived=true"), [[director.id], 1]);
  for (const limit of ["0", "-1", "1.5", "all", ""]) await api(`/sessions?limit=${limit}`, { as, status: 400 });
});

test("`recent` gives what the sidebar shows: the pinned sessions, the last others and the open one", async () => {
  const { as, one, chatOne, chatTwo, director } = await setup();
  const [old, newer, newest] = await Promise.all([1, 2, 3].map(() => create(as, { workspace: one.slug })));
  for (const [at, { id }] of [[1, old], [2_000, newer], [3_000, newest]]) {
    await sql`update sessions set updated_at = ${at} where id = ${id}`;
  }
  assert.deepEqual(await ids(as, "?recent=2"), [newest.id, newer.id]);
  // A pinned one is there however old it is, and takes no place of a recent one.
  await patch(as, chatOne.id, { pinned: true });
  assert.deepEqual(await ids(as, "?recent=2"), [newest.id, newer.id, chatOne.id]);
  // So is the one whose page is open; once, when it is there anyway.
  assert.deepEqual(await ids(as, `?recent=2&open=${old.id}`), [newest.id, newer.id, chatOne.id, old.id]);
  assert.deepEqual(await ids(as, `?recent=2&open=${newest.id}`), [newest.id, newer.id, chatOne.id]);
  assert.deepEqual(await ids(as, "?recent=2&open=nonsense"), [newest.id, newer.id, chatOne.id]);
  // Never an archived one, or someone else's.
  await patch(as, newest.id, { archived: true });
  await patch(as, chatOne.id, { archived: true });
  assert.deepEqual(await ids(as, `?recent=2&open=${newest.id}`), [newer.id, director.id]);
  const other = await setup();
  assert.deepEqual(await ids(as, `?recent=2&open=${other.chatOne.id}`), [newer.id, director.id]);
  assert.deepEqual(await ids(as, "?recent=50"), [newer.id, director.id, chatTwo.id, old.id]);
  await api("/sessions?recent=0", { as, status: 400 });
});

test("the recent sessions of the sidebar can be narrowed, and taken by when they were started", async () => {
  const { as, one, two, chatOne, chatTwo, director } = await setup();
  const now = Date.now();
  const hour = 60 * 60_000;
  const [running, waiting, failed] = await Promise.all([1, 2, 3].map(() => create(as, { workspace: one.slug })));
  const run = (status) => JSON.stringify({ id: randomUUID(), status });
  for (const [{ id }, updated, created, active, last] of [
    // The last run of one that works again doesn't count.
    [running, now - hour, 1, run("running"), run("failed")],
    [waiting, now - 2 * hour, 2, null, run("completed")],
    [failed, now - 30 * hour, 3, null, run("failed")],
    [chatOne, now - 80 * hour, 6, null, run("completed")],
    [chatTwo, now - 90 * hour, 5, null, run("cancelled")],
    [director, now - 800 * hour, 4, null, null],
  ]) {
    await sql`
      update sessions set updated_at = ${updated}, created_at = ${created}, active_run = ${active}, last_run = ${last}
      where id = ${id}`;
  }
  const [transcript] = await sql`
    insert into sessions (workspace_id, user_id, title, kind) values (${one.id}, ${as.id}, 'Sub', 'subagent') returning id`;
  await sql`
    insert into subagents (workspace_id, parent_session_id, session_id, batch_id, agent_id, agent_name, title, prompt, run_id, status, delivery)
    values (${one.id}, ${waiting.id}, ${transcript.id}, ${randomUUID()}, ${randomUUID()}, 'A', 'T', 'P', ${randomUUID()}, 'running', 'pending')`;

  const recent = (query, count = 20) => ids(as, `?recent=${count}&${query}`);
  assert.deepEqual(await recent(`workspace=${one.slug}`), [running.id, waiting.id, failed.id, chatOne.id]);
  assert.deepEqual(await recent(`workspace=${two.id}`), [chatTwo.id]);
  assert.deepEqual(await recent("workspace=director"), [director.id]);
  assert.deepEqual(await recent("status=working"), [running.id, waiting.id]);
  assert.deepEqual(await recent("status=failed"), [failed.id]);
  assert.deepEqual(await recent("status=completed"), [chatOne.id]);
  assert.deepEqual(await recent("status=cancelled"), [chatTwo.id]);
  assert.deepEqual(await recent("days=1"), [running.id, waiting.id]);
  assert.deepEqual(await recent("days=30"), [running.id, waiting.id, failed.id, chatOne.id, chatTwo.id]);
  assert.equal((await recent("days=999999999")).length, 6);
  assert.deepEqual(await recent(`workspace=${one.slug}&status=failed&days=3`), [failed.id]);
  assert.deepEqual(await recent(`workspace=${two.slug}&status=failed`), []);
  // Older ones take the places of those left out.
  assert.deepEqual(await recent("status=completed", 1), [chatOne.id]);
  // `sort` says which are the newest; the list stays by last change.
  assert.deepEqual(await recent("sort=updated", 2), [running.id, waiting.id]);
  assert.deepEqual(await recent("sort=created", 2), [chatOne.id, chatTwo.id]);

  // The pinned ones and the open one are there whatever the filters say.
  await patch(as, chatTwo.id, { pinned: true });
  assert.deepEqual(await recent(`workspace=director&open=${failed.id}`), [failed.id, chatTwo.id, director.id]);

  for (const query of ["status=done", "status=", "days=0", "days=week", "sort=title"]) {
    await api(`/sessions?recent=20&${query}`, { as, status: 400 });
  }
  const other = await setup();
  await api(`/sessions?recent=20&workspace=${other.one.id}`, { as, status: 404 });
});

test("archiving and restoring reach whoever has the session open", async () => {
  const { as, chatOne, director } = await setup();
  const events = (id) => sql`
    select event from session_events where session_id = ${id} and event->>'type' = 'archive-updated' order by seq`.then(
    (rows) => rows.map(({ event }) => Boolean(event.archivedAt))
  );
  for (const { id } of [chatOne, director]) {
    const [before] = await sql`select updated_at, last_activity_at from sessions where id = ${id}`;
    // One event per change; the second time nothing changes.
    for (const archived of [true, true, false, false]) await patch(as, id, { archived });
    assert.deepEqual(await events(id), [true, false]);
    assert.deepEqual(await sql`select updated_at, last_activity_at from sessions where id = ${id}`.then(([row]) => row), before);
    await api("/sessions/bulk", { as, method: "POST", body: { action: "archive", ids: [id] } });
  }
  // Writing in it brings it back.
  await api(`/sessions/${director.id}/runs`, { as, method: "POST", body: { message: "Hi" }, status: 202 });
  assert.deepEqual(await events(director.id), [true, false, true, false]);
});

test("an inbox item names its session when the user's own list has it", async () => {
  const { as, one, chatOne } = await setup();
  const other = await signUp();
  const [theirs] = await sql`
    insert into sessions (workspace_id, user_id, title) values (${one.id}, ${other.id}, 'Theirs') returning id`;
  for (const id of [chatOne.id, theirs.id, null]) {
    await sql`
      insert into inbox_items (workspace_id, user_id, kind, title, sender, session_id)
      values (${one.id}, ${as.id}, 'failure', 'Look', 'Watchdog', ${id})`;
  }
  const titles = async () => {
    const { items } = await api("/inbox", { as });
    assert.equal(items.length, 3);
    return items.flatMap(({ sessionId, sessionTitle }) => (sessionTitle ? [[sessionId, sessionTitle]] : []));
  };
  assert.deepEqual(await titles(), [[chatOne.id, "First"]]);
  await patch(as, chatOne.id, { archived: true });
  assert.deepEqual(await titles(), []);
});

test("someone without a workspace has empty lists and can still use the director", async () => {
  const as = await signUp();
  assert.deepEqual(await api("/sessions", { as }), { sessions: [] });
  assert.deepEqual(await api("/tasks", { as }), { tasks: [], labels: [], sessions: {} });
  const session = await create(as, { kind: "director" });
  assert.equal(session.workspace, null);
  assert.deepEqual(await ids(as), [session.id]);
  await api(`/sessions/${session.id}/runs`, { as, method: "POST", body: { message: "Hi" }, status: 202 });
  assert.equal((await api(`/sessions/${session.id}`, { as })).session.messages.length, 1);
  await api("/sessions", { as, method: "POST", body: { kind: "chat" }, status: 400 });
});

test("a session is created from a valid body only", async () => {
  const { as, one } = await setup();
  for (const body of [
    null,
    [],
    { kind: "task", workspace: one.slug },
    { kind: "chat", workspace: 1 },
    { workspace: one.slug, title: 1 },
    { kind: "director", autonomy: "reckless" },
  ]) {
    await api("/sessions", { as, method: "POST", body, status: 400 });
  }
  await api("/sessions", { as, method: "POST", body: { workspace: "no-such" }, status: 404 });
  assert.equal((await ids(as)).length, 3);
});

test("a patch changes one field", async () => {
  const { as, chatOne, director } = await setup();
  for (const { id } of [chatOne, director]) {
    for (const body of [null, {}, { pinned: "yes" }, { archived: 1 }, { pinned: true, archived: true }, { title: "x" }]) {
      await patch(as, id, body, 400);
    }
    for (const field of ["pinned", "archived"]) {
      const [{ before }] = await sql`select updated_at as before from sessions where id = ${id}`;
      for (const value of [true, false]) {
        await patch(as, id, { [field]: value });
        const [row] = await sql`select pinned_at, archived_at, updated_at from sessions where id = ${id}`;
        assert.equal(Boolean(row[`${field}_at`]), value);
        assert.equal(Number(row.updated_at), Number(before), "it isn't a change of the conversation");
      }
    }
  }
  await patch(as, director.id, { autonomy: "read_only_nonsense" }, 400);
  await patch(as, director.id, { autonomy: "automatic" });
  await patch(as, chatOne.id, { autonomy: "automatic" }, 409);
});

test("a director session takes one message at a time, without files", async () => {
  const { as, director } = await setup();
  const send = (body, status) => api(`/sessions/${director.id}/runs`, { as, method: "POST", body, status });
  await send({ message: "Look", attachments: [randomUUID()] }, 400);
  await send({ message: "Look" }, 202);
  await send({ message: "And this" }, 409);
  assert.equal((await sql`select 1 from queued_messages where session_id = ${director.id}`).length, 0);
  await api(`/sessions/${director.id}/stop`, { as, method: "POST", status: 202 });
});

test("the account's tasks are the assigned ones of every open workspace, by last change", async () => {
  const { as, one, two } = await setup();
  const other = await setup();
  const add = async (workspace, title, assignee, updatedAt, archivedAt = null) => {
    const [{ next }] = await sql`select coalesce(max(number), 0) + 1 as next from tasks where workspace_id = ${workspace.id}`;
    const [row] = await sql`
      insert into tasks (workspace_id, number, title, assignee_user_id, updated_at, archived_at)
      values (${workspace.id}, ${next}, ${title}, ${assignee}, ${updatedAt}, ${archivedAt}) returning id`;
    return row.id;
  };
  const a = await add(one, "A", as.id, 1_000);
  const b = await add(two, "B", as.id, 3_000);
  const c = await add(one, "C", as.id, 2_000, 5_000);
  await add(one, "Nobody's", null, 4_000);
  // Assigned, but in a workspace they can't open.
  await add(other.one, "Out of reach", as.id, 5_000);
  const { label } = await api(`/workspaces/${two.slug}/tasks/labels`, { as, method: "POST", body: { name: "Bug" }, status: 201 });
  await api(`/workspaces/${other.one.slug}/tasks/labels`, { as: other.as, method: "POST", body: { name: "Theirs" }, status: 201 });
  const [session] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, task_id) values (${one.id}, ${as.id}, 'A', 'task', ${a}) returning id`;

  const list = await api("/tasks", { as });
  assert.deepEqual(list.tasks.map(({ id }) => id), [b, a]);
  assert.deepEqual(list.tasks.map(({ workspace }) => workspace), [ref(two), ref(one)]);
  assert.deepEqual(list.labels, [{ ...label, workspaceId: two.id }]);
  assert.deepEqual(Object.keys(list.sessions), [a]);
  assert.equal(list.sessions[a].id, session.id);

  assert.deepEqual((await api("/tasks?archived=only", { as })).tasks.map(({ id }) => id), [c]);
  assert.deepEqual((await api("/tasks?archived=include", { as })).tasks.map(({ id }) => id), [b, c, a]);
  await api("/tasks?archived=true", { as, status: 400 });

  const detail = await api(`/tasks/${a}`, { as });
  assert.equal(detail.task.id, a);
  assert.deepEqual(detail.workspace, ref(one));
});

test("the inbox counts name every workspace the caller can open, and no other", async () => {
  const { as, one, two } = await setup();
  const other = await setup();
  for (const [workspace, unread] of [[one, 1], [one, 1], [one, 0], [other.one, 1]]) {
    await sql`
      insert into inbox_items (workspace_id, user_id, kind, title, sender, unread)
      values (${workspace.id}, ${as.id}, 'failure', 'Look', 'Watchdog', ${unread})`;
  }
  // The web app tells by them that a workspace was added or lost.
  const { counts, unread } = await api("/inbox", { as });
  assert.deepEqual(counts, { [one.id]: 2, [two.id]: 0 });
  assert.equal(unread, 2);
});

test("the inbox has the items of every workspace, and can be narrowed to one", async () => {
  const { as, one, two } = await setup();
  const other = await setup();
  const add = async (workspace, title) => {
    const [row] = await sql`
      insert into inbox_items (workspace_id, user_id, kind, title, sender)
      values (${workspace.id}, ${as.id}, 'failure', ${title}, 'Watchdog') returning id`;
    return row.id;
  };
  await add(one, "One");
  await add(two, "Two");
  // Of a workspace they are not in, or no longer: hidden, and out of reach by its id too.
  const hidden = await add(other.one, "Hidden");

  const read = (query = "") => api(`/inbox${query}`, { as });
  const titles = async (query) => (await read(query)).items.map(({ title }) => title).sort();
  const all = (body, status = 200) => api("/inbox", { as, method: "PATCH", body, status });

  const { items, unread } = await read();
  assert.deepEqual(items.map(({ title, workspace }) => [title, workspace]).sort(), [["One", ref(one)], ["Two", ref(two)]]);
  assert.equal(unread, 2);
  for (const name of [one.slug, one.id]) {
    const narrowed = await read(`?workspace=${name}`);
    assert.deepEqual(narrowed.items.map(({ title }) => title), ["One"]);
    assert.equal(narrowed.unread, 1);
    // They still count every workspace.
    assert.deepEqual(narrowed.counts, { [one.id]: 1, [two.id]: 1 });
  }

  assert.deepEqual(await all({ action: "read-all", workspace: one.slug }), { marked: 1 });
  assert.deepEqual((await read()).counts, { [one.id]: 0, [two.id]: 1 });
  assert.deepEqual(await all({ action: "archive-all", workspace: two.id }), { archived: 1 });
  assert.deepEqual(await titles(), ["One"]);
  assert.deepEqual(await titles("?archived=true"), ["Two"]);
  assert.deepEqual(await titles(`?archived=true&workspace=${one.slug}`), []);
  assert.deepEqual(await all({ action: "archive-all" }), { archived: 1 });
  assert.deepEqual(await titles("?archived=true"), ["One", "Two"]);

  for (const name of [other.one.slug, "nope", ""]) {
    await api(`/inbox?workspace=${name}`, { as, status: 404 });
    await all({ action: "archive-all", workspace: name }, 404);
  }
  await all({ action: "read-all", workspace: 1 }, 400);
  await api(`/inbox/${hidden}`, { as, method: "PATCH", body: { unread: false }, status: 404 });
  await api(`/inbox/${hidden}`, { as, method: "DELETE", status: 404 });
  await api(`/inbox/${hidden}/restore`, { as, method: "POST", status: 404 });
  const [row] = await sql`select unread, archived from inbox_items where id = ${hidden}`;
  assert.deepEqual([!!row.unread, !!row.archived], [true, false]);
  // A workspace has none of its own.
  await api(`/workspaces/${one.slug}/inbox`, { as, status: 404 });
});

test("it all works for the one account of `local` mode", async () => {
  const other = await setup();
  process.env.APEX_MODE = "local";
  try {
    const response = await fetch(new URL("/api/auth/local?token=launch", baseUrl), { redirect: "manual" });
    assert.equal(response.status, 302);
    const as = { cookie: response.headers.getSetCookie()[0].split(";")[0] };
    const mine = await newWorkspace(as, "Local");
    const chat = await create(as, { workspace: mine.slug });
    const director = await create(as, { kind: "director" });
    assert.deepEqual((await ids(as)).sort(), [chat.id, director.id].sort());
    assert.deepEqual((await api("/tasks", { as })).tasks, []);
    for (const { id } of [chat, director]) {
      assert.equal((await api(`/sessions/${id}`, { as })).session.id, id);
      await api(`/sessions/${id}`, { as, method: "DELETE", status: 204 });
    }
    // Being the only account opens nobody else's session.
    await api(`/sessions/${other.chatOne.id}`, { as, status: 404 });
  } finally {
    delete process.env.APEX_MODE;
  }
});
