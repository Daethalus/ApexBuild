// Messages written while a session's run is still working: they wait in the session's queue instead of being
// refused, join the conversation and start a run of their own when the run
// before them ends, and can be taken back until then. "Stop all" withdraws
// them too. The backend's own functions run against the test database, with no
// worker: a run is finished the way its runner's last event would.
//
// removed in finally; existing workspaces and their contents are never edited.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";

/** @type {typeof import("../src/server/runs.ts")} */
let runs;
/** @type {typeof import("../src/server/sessions-store.ts")} */
let store;
/** @type {typeof import("../src/server/subagents.ts")} */
let subagents;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;

const workspaceIds = [];
const userIds = [];

before(async () => {
  runs = await import("../src/server/runs.ts");
  store = await import("../src/server/sessions-store.ts");
  subagents = await import("../src/server/subagents.ts");
  dbModule = await import("../src/server/db/index.ts");
});

/** A workspace with a manager agent and one of the member's chat sessions. */
async function setUp() {
  const [user] = await sql`
    insert into users (email, name)
    values (${`queue-${randomUUID()}@example.com`}, 'Queue test')
    returning id`;
  userIds.push(user.id);
  const [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Queue test', ${`queue-${randomUUID().slice(0, 8)}`})
    returning id`;
  workspaceIds.push(workspace.id);
  await sql`insert into workspace_members (workspace_id, user_id, role)
    values (${workspace.id}, ${user.id}, 'admin')`;

  const runtimes = JSON.stringify([{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }]);
  const [manager] = await sql`
    insert into agents (workspace_id, user_id, name, role, instructions, runtimes, is_default)
    values (${workspace.id}, ${user.id}, 'Manager', 'manager', 'Test.', ${runtimes}, true)
    returning id`;
  const [session] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, agent_id)
    values (${workspace.id}, ${user.id}, 'Queued messages', 'chat', ${manager.id})
    returning id`;
  return {
    userId: user.id,
    workspaceId: workspace.id,
    managerId: manager.id,
    sessionId: session.id,
  };
}

/** What the session page's snapshot would show. */
const detail = (env) => store.getSession(env.sessionId, env.userId, env.workspaceId);

/** The session's active (queued or running) run row, if any. */
async function activeRun(sessionId) {
  const [row] = await sql`
    select id, status, assignment from runs
    where session_id = ${sessionId} and status in ('queued', 'running')
    order by created_at desc`;
  return row ?? null;
}

/** Finish the session's active run the way its runner's last event does. */
async function finishActive(sessionId, status = "completed") {
  const active = await activeRun(sessionId);
  assert.ok(active, "the session has an active run to finish");
  return dbModule.db().transaction(async (tx) => {
    const locked = await runs.lockRun(tx, active.id);
    assert.ok(locked, "the run is still there");
    return runs.finishRun(tx, locked, status);
  });
}

const send = (env, message, messageId = `msg-${randomUUID()}`, extra = {}) =>
  runs.startRun(env.sessionId, { message, messageId, ...extra }, env.workspaceId, env.userId);

test("a message written while a run works waits, then starts on its own", { timeout: 60_000 }, async () => {
  const env = await setUp();
  const first = await send(env, "First");
  assert.equal(first.run?.status, "queued");
  assert.equal(first.queued, undefined);

  const second = await send(env, "Second", "msg-second");
  assert.equal(second.run, null, "no run starts while the first is queued");
  assert.equal(second.queued?.messageId, "msg-second");
  assert.equal(second.queued?.text, "Second");

  let snapshot = await detail(env);
  // The queued message is not in the conversation yet: if it were, a reply
  // that starts later would land after it.
  assert.deepEqual(snapshot.messages.map((m) => m.versions[0]), ["First"]);
  assert.deepEqual(snapshot.queued.map((q) => q.text), ["Second"]);
  assert.equal(snapshot.activeRun?.id, first.run.id);

  await finishActive(env.sessionId);

  snapshot = await detail(env);
  assert.deepEqual(snapshot.messages.map((m) => m.versions[0]), ["First", "Second"]);
  assert.deepEqual(snapshot.queued, []);
  const next = snapshot.activeRun;
  assert.ok(next, "the queued message started a run of its own");
  assert.notEqual(next.id, first.run.id);
  assert.equal(next.trigger, "user");

  const assignment = await sql`
    select assignment from runs where id = ${next.id}`;
  assert.equal(assignment[0].assignment.prompt, "Second");
  assert.equal(
    assignment[0].assignment.history.at(-1).id,
    "msg-second",
    "the run's history ends with its own message"
  );
  assert.equal(
    assignment[0].assignment.history.filter((m) => m.role === "user").length,
    2,
    "the earlier turn is in its history"
  );
});

test("the queue keeps its order", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await send(env, "First");
  await send(env, "Second");
  await send(env, "Third");

  await finishActive(env.sessionId);
  let snapshot = await detail(env);
  assert.deepEqual(snapshot.messages.map((m) => m.versions[0]), ["First", "Second"]);
  assert.deepEqual(snapshot.queued.map((q) => q.text), ["Third"]);

  // A fourth message written while the second run works waits behind it.
  await send(env, "Fourth");
  await finishActive(env.sessionId);
  snapshot = await detail(env);
  assert.deepEqual(snapshot.messages.map((m) => m.versions[0]), [
    "First",
    "Second",
    "Third",
  ]);
  assert.deepEqual(snapshot.queued.map((q) => q.text), ["Fourth"]);
  assert.equal((await activeRun(env.sessionId))?.assignment.prompt, "Third");
});

test("a queued message can be taken back before it starts", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await send(env, "First");

  // A file the message carries is attached to the id it will get, so the
  // unattached-upload sweeper leaves it alone.
  const [file] = await sql`
    insert into files (workspace_id, session_id, name, content_type, size, storage_key)
    values (${env.workspaceId}, ${env.sessionId}, 'notes.txt', 'text/plain', 5,
      ${`${env.workspaceId}/${env.sessionId}/${randomUUID()}`})
    returning id`;
  await send(env, "Second", "msg-second", { attachments: [file.id] });
  let snapshot = await detail(env);
  assert.deepEqual(snapshot.queued[0].attachments?.map((f) => f.name), ["notes.txt"]);
  const [attached] = await sql`select message_id from files where id = ${file.id}`;
  assert.equal(attached.message_id, "msg-second");

  assert.equal(
    await runs.withdrawQueuedTurn(env.sessionId, "msg-second", env.workspaceId, env.userId),
    true
  );
  snapshot = await detail(env);
  assert.deepEqual(snapshot.queued, []);
  assert.deepEqual(snapshot.messages.map((m) => m.versions[0]), ["First"]);
  const gone = await sql`select id from files where id = ${file.id}`;
  assert.equal(gone.length, 0, "the withdrawn message's file row is gone");

  // Its turn never started, and it isn't in the queue any more.
  assert.equal(
    await runs.withdrawQueuedTurn(env.sessionId, "msg-second", env.workspaceId, env.userId),
    false
  );
});

test("stop all withdraws the queued messages", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await send(env, "First");
  await send(env, "Second");

  assert.equal(await subagents.stopSession(env.sessionId, env.workspaceId, env.userId), true);

  const snapshot = await detail(env);
  assert.deepEqual(snapshot.queued, []);
  assert.deepEqual(
    snapshot.messages.map((m) => m.versions[0]),
    ["First"],
    "the queued message never joined the conversation"
  );
  assert.equal(snapshot.activeRun, null, "nothing starts behind the stopped run");
  assert.equal((await activeRun(env.sessionId)), null);
});

test("regenerating waits for the run in progress", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await send(env, "First");
  await assert.rejects(
    runs.startRun(env.sessionId, { regenerate: true }, env.workspaceId, env.userId),
    (err) => err.status === 409 && /already in progress/.test(err.message)
  );
});

test("the queue has a limit", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await send(env, "First");
  for (let i = 0; i < runs.MAX_QUEUED_MESSAGES; i++) await send(env, `Queued ${i}`);
  await assert.rejects(
    send(env, "One too many"),
    (err) => err.status === 429 && /waiting/.test(err.message)
  );
});

test("a message written in a session with no run starts at once, behind what waits", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await send(env, "First");
  await send(env, "Second");
  await finishActive(env.sessionId);
  // The second message's run is active; cancel it the way "Stop" does, so the
  // session sits idle with its queue already empty.
  const active = await activeRun(env.sessionId);
  await dbModule.db().transaction((tx) => runs.cancelRunInTx(tx, active.id, env.workspaceId));

  const third = await send(env, "Third");
  assert.ok(third.run, "the session is idle, so this message starts a run");
  assert.equal(third.queued, undefined);
});

test("a queue no manager could start waits for the sweeper's pass", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await send(env, "First");
  await send(env, "Second");
  // The manager the messages were written for is deleted before the first
  // reply ends, and nothing replaces it yet.
  await sql`delete from agents where id = ${env.managerId}`;
  await finishActive(env.sessionId);
  let snapshot = await detail(env);
  assert.deepEqual(snapshot.messages.map((m) => m.versions[0]), ["First"]);
  assert.deepEqual(snapshot.queued.map((q) => q.text), ["Second"], "the message stays queued");
  assert.equal(await activeRun(env.sessionId), null, "no run started without a manager");

  const runtimes = JSON.stringify([{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }]);
  const [replacement] = await sql`
    insert into agents (workspace_id, user_id, name, role, instructions, runtimes, is_default)
    values (${env.workspaceId}, ${env.userId}, 'Replacement manager', 'manager', 'Test.', ${runtimes}, true)
    returning id`;
  await runs.reconcileQueuedMessages();

  snapshot = await detail(env);
  assert.deepEqual(snapshot.queued, []);
  assert.deepEqual(snapshot.messages.map((m) => m.versions[0]), ["First", "Second"]);
  const [started] = await sql`
    select assignment from runs where id = ${snapshot.activeRun.id}`;
  assert.equal(started.assignment.agent.id, replacement.id, "the replacement manager answers");
});

test("a message has the time it was written, and a reply the time it was finished", { timeout: 60_000 }, async () => {
  const env = await setUp();
  const first = await send(env, "First");
  await send(env, "Second", "msg-second");
  // It waits for a while.
  const written = new Date(Date.now() - 3_600_000);
  await sql`update queued_messages set created_at = ${written} where message_id = 'msg-second'`;

  const append = (event) =>
    dbModule.db().transaction(async (tx) => (await store.appendEvents(tx, env.sessionId, [event], first.run.id))[0].at);
  const reply = { role: "assistant", versions: [""], streaming: true };
  const started = await append({ type: "message-added", message: { ...reply, id: "msg-reply" } });
  assert.equal((await detail(env)).messages.at(-1).sentAt, started, "when it started, while it is written");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const finished = await append({ type: "message-finished", messageId: "msg-reply" });
  assert.notEqual(finished, started);
  // A reply that the end of its run cut off.
  const cutOff = await append({ type: "message-added", message: { ...reply, id: "msg-cut-off" } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await finishActive(env.sessionId, "failed");

  const { messages } = await detail(env);
  const sentAt = Object.fromEntries(messages.map((m) => [m.versions[0] || m.id, m.sentAt]));
  assert.ok(sentAt.First && sentAt.First <= started);
  assert.equal(sentAt["msg-reply"], finished);
  assert.ok(sentAt["msg-cut-off"] > cutOff);
  assert.equal(sentAt.Second, written.toISOString(), "not when its turn started");
});
