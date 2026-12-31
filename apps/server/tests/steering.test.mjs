// Messages sent to the agent while it replies: they wait in the session's queue
// only until its runner reports them read, join the conversation there, and
// are part of the same run. One the agent never reads starts its own
// run, like any queued message. The backend's own functions run against the
// test database; the runner's side is played by the test.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { before, test } from "node:test";

/** @type {typeof import("../src/server/runs.ts")} */
let runs;
/** @type {typeof import("../src/server/sessions-store.ts")} */
let store;
/** @type {typeof import("../src/server/files/store.ts")} */
let files;

before(async () => {
  runs = await import("../src/server/runs.ts");
  store = await import("../src/server/sessions-store.ts");
  files = await import("../src/server/files/store.ts");
});

/** A chat session whose agent is replying to "First", with a runner attached. */
async function setUp() {
  const [user] = await sql`
    insert into users (email, name) values (${`steer-${randomUUID()}@example.com`}, 'Steering test') returning id`;
  const [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Steering test', ${`steer-${randomUUID().slice(0, 8)}`}) returning id`;
  await sql`insert into workspace_members (workspace_id, user_id, role) values (${workspace.id}, ${user.id}, 'admin')`;
  const runtimes = JSON.stringify([{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }]);
  const [manager] = await sql`
    insert into agents (workspace_id, user_id, name, role, instructions, runtimes, is_default)
    values (${workspace.id}, ${user.id}, 'Manager', 'manager', 'Test.', ${runtimes}, true) returning id`;
  const [session] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, agent_id)
    values (${workspace.id}, ${user.id}, 'Steering', 'chat', ${manager.id}) returning id`;
  const env = { userId: user.id, workspaceId: workspace.id, sessionId: session.id };
  const { run } = await send(env, "First", { messageId: "msg-first" });
  return { ...env, run: await attach(run.id) };
}

/** Attach the test as a run's runner: returns its side of the protocol. */
async function attach(runId) {
  const token = randomUUID();
  await sql`
    update runs set attached = true, worker_id = 'steering-test',
      token_hash = ${createHash("sha256").update(token).digest("hex")}, lease_expires_at = now() + (60 * 1000)
    where id = ${runId}`;
  let seq = 0;
  const report = async (...events) => {
    const result = await runs.ingestEvents(runId, token, events.map((event) => ({ ...event, seq: ++seq })));
    assert.equal(result.status, "ok");
    assert.equal(result.value.lastSeq, seq);
  };
  await report({ type: "run-started" });
  return {
    id: runId,
    report,
    write: (messageId, text) =>
      report({ type: "message-start", messageId }, { type: "text-delta", messageId, delta: text }, { type: "message-finish", messageId }),
    /** Open the command stream. */
    async commands() {
      const received = [];
      const result = await runs.subscribeCommands(runId, token, {
        onCommand: (command) => received.push(command),
        onClose: () => received.push({ type: "closed" }),
      });
      assert.equal(result.status, "ok");
      return { received, close: result.value };
    },
  };
}

const send = (env, message, { messageId = `msg-${randomUUID()}`, ...extra } = {}) =>
  runs.startRun(env.sessionId, { message, messageId, ...extra }, env.workspaceId, env.userId);
const steer = (env, message, extra) => send(env, message, { steer: true, ...extra });
const sendNow = (env, messageId, userId = env.userId) =>
  runs.steerQueuedMessage(env.sessionId, messageId, env.workspaceId, userId);
const withdraw = (env, messageId) =>
  runs.withdrawQueuedTurn(env.sessionId, messageId, env.workspaceId, env.userId);
const detail = (env) => store.getSession(env.sessionId, env.userId, env.workspaceId);
const texts = (snapshot) => snapshot.messages.map((m) => m.versions[0]);
const waiting = (snapshot) => snapshot.queued.map((q) => [q.text, q.steering ?? false]);

/** An uploaded file of the session. */
async function upload(env, name) {
  const [file] = await sql`
    insert into files (workspace_id, session_id, name, content_type, size, storage_key)
    values (${env.workspaceId}, ${env.sessionId}, ${name}, 'text/plain', 5,
      ${`${env.workspaceId}/${env.sessionId}/${randomUUID()}`}) returning id`;
  return file.id;
}

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("timed out");
}

test("a message sent while the agent replies is read in the same run", { timeout: 60_000 }, async () => {
  const env = await setUp();
  const commands = await env.run.commands();
  assert.deepEqual(commands.received, []);
  await env.run.write("reply-1", "Working on it.");
  await sql`update sessions set auto_wakes = 3 where id = ${env.sessionId}`;

  const sent = await steer(env, "Second", { messageId: "msg-second" });
  assert.equal(sent.run, null);
  assert.equal(sent.queued.steering, true);
  await until(() => commands.received.length);
  assert.deepEqual(commands.received, [{ type: "message", message: { id: "msg-second", text: "Second" } }]);
  let snapshot = await detail(env);
  assert.deepEqual(waiting(snapshot), [["Second", true]]);
  assert.deepEqual(texts(snapshot), ["First", "Working on it."], "not in the conversation before it is read");

  await env.run.report({ type: "user-message-read", messageId: "msg-second" });
  snapshot = await detail(env);
  assert.deepEqual(snapshot.queued, []);
  assert.equal(snapshot.activeRun.id, env.run.id);
  const message = snapshot.messages.at(-1);
  assert.equal(message.role, "user");
  assert.equal(message.sentAt, sent.queued.createdAt);
  const [{ auto_wakes: wakes }] = await sql`select auto_wakes from sessions where id = ${env.sessionId}`;
  assert.equal(wakes, 0, "it starts a fresh budget, as the user's messages do");

  // The live events tell a page the same as the snapshot.
  const events = await sql`select event from session_events where session_id = ${env.sessionId} order by seq`;
  const added = events.findIndex(({ event }) => event.type === "message-added" && event.message.id === "msg-second");
  assert.deepEqual(events[added + 1].event, { type: "queue-updated", queued: [] });

  await env.run.write("reply-2", "Done, both.");
  await env.run.report({ type: "run-finished", status: "completed" });
  snapshot = await detail(env);
  assert.deepEqual(texts(snapshot), ["First", "Working on it.", "Second", "Done, both."]);
  assert.equal(snapshot.activeRun, null, "no run of its own");
  commands.close();

  // The next turn has it all in its history.
  const next = await send(env, "Third");
  const [{ assignment }] = await sql`select assignment from runs where id = ${next.run.id}`;
  assert.deepEqual(assignment.history.map((m) => m.role), ["user", "assistant", "user", "assistant", "user"]);
});

test("a message is read once, and only by the run it was sent to", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await steer(env, "Second", { messageId: "msg-second" });
  await send(env, "Later", { messageId: "msg-later" });
  await env.run.report(
    { type: "user-message-read", messageId: "msg-second" },
    { type: "user-message-read", messageId: "msg-second" },
    { type: "user-message-read", messageId: "msg-later" },
    { type: "user-message-read", messageId: "msg-made-up" }
  );
  const snapshot = await detail(env);
  assert.deepEqual(texts(snapshot), ["First", "Second"]);
  assert.deepEqual(waiting(snapshot), [["Later", false]]);
});

test("a queued message can be sent to the agent that is replying", { timeout: 60_000 }, async () => {
  const env = await setUp();
  const commands = await env.run.commands();
  await send(env, "Second", { messageId: "msg-second" });
  await send(env, "Third", { messageId: "msg-third" });
  assert.deepEqual(commands.received, [], "queued messages wait for the reply to end");

  assert.equal((await sendNow(env, "msg-third")).steering, true);
  await until(() => commands.received.length);
  assert.deepEqual(commands.received.map(({ message }) => message.text), ["Third"]);
  assert.deepEqual(waiting(await detail(env)), [["Second", false], ["Third", true]]);

  await env.run.report({ type: "user-message-read", messageId: "msg-third" }, { type: "run-finished", status: "completed" });
  const snapshot = await detail(env);
  assert.deepEqual(texts(snapshot), ["First", "Third", "Second"]);
  assert.notEqual(snapshot.activeRun.id, env.run.id, "the other one starts a run");
  commands.close();

  assert.equal(await sendNow(env, "msg-third"), null, "it isn't queued any more");
  const [stranger] = await sql`
    insert into users (email, name) values (${`steer-${randomUUID()}@example.com`}, 'Stranger') returning id`;
  await send(env, "Fourth", { messageId: "msg-fourth" });
  assert.equal(await sendNow(env, "msg-fourth", stranger.id), null, "only who can write in the session sends");
});

test("a runner that connects late or again gets what its agent hasn't read", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await steer(env, "Second", { messageId: "msg-second" });
  await steer(env, "Third", { messageId: "msg-third" });
  const first = await env.run.commands();
  assert.deepEqual(first.received.map(({ message }) => message.text), ["Second", "Third"]);
  first.close();

  await env.run.report({ type: "user-message-read", messageId: "msg-second" });
  const again = await env.run.commands();
  assert.deepEqual(again.received.map(({ message }) => message.text), ["Third"]);
  again.close();
});

test("a message on its way to the agent can't be taken back", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await steer(env, "Second", { messageId: "msg-second" });
  await assert.rejects(withdraw(env, "msg-second"), (err) => err.status === 409 && /already getting/.test(err.message));
  assert.deepEqual(waiting(await detail(env)), [["Second", true]]);
});

test("messages a run never read start the next one, which reads the rest", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await steer(env, "Second", { messageId: "msg-second" });
  await steer(env, "Third", { messageId: "msg-third" });
  await send(env, "Fourth", { messageId: "msg-fourth" });
  await env.run.report({ type: "run-finished", status: "failed", error: "The provider is down" });

  let snapshot = await detail(env);
  assert.deepEqual(texts(snapshot), ["First", "Second"]);
  assert.notEqual(snapshot.activeRun.id, env.run.id);
  assert.deepEqual(waiting(snapshot), [["Third", true], ["Fourth", false]]);

  const next = await attach(snapshot.activeRun.id);
  const commands = await next.commands();
  assert.deepEqual(commands.received.map(({ message }) => message.text), ["Third"]);
  await next.report({ type: "user-message-read", messageId: "msg-third" }, { type: "run-finished", status: "completed" });
  assert.deepEqual(commands.received.at(-1), { type: "closed" });
  snapshot = await detail(env);
  assert.deepEqual(texts(snapshot), ["First", "Second", "Third", "Fourth"]);
});

test("a run that is being stopped gets no messages", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await sql`update runs set cancel_requested = true where id = ${env.run.id}`;
  const sent = await steer(env, "Second", { messageId: "msg-second" });
  assert.equal(sent.queued.steering, undefined);
  assert.equal((await sendNow(env, "msg-second")).steering, undefined);
  const commands = await env.run.commands();
  assert.deepEqual(commands.received, [{ type: "cancel" }]);
  commands.close();
  assert.equal(await withdraw(env, "msg-second"), true, "it can be taken back like any queued message");
});

test("without a reply in progress, the message starts one", { timeout: 60_000 }, async () => {
  const env = await setUp();
  await env.run.report({ type: "run-finished", status: "completed" });
  const sent = await steer(env, "Second");
  assert.ok(sent.run);
  assert.equal(sent.queued, undefined);
  assert.deepEqual(texts(await detail(env)), ["First", "Second"]);
});

test("the agent gets a message's files, under the names they keep", { timeout: 60_000 }, async () => {
  const env = await setUp();
  const commands = await env.run.commands();
  const [first, second, queued] = [await upload(env, "notes.txt"), await upload(env, "notes.txt"), await upload(env, "later.txt")];
  await steer(env, "Read this", { messageId: "msg-one", attachments: [first] });
  await steer(env, "", { messageId: "msg-two", attachments: [second] });
  await send(env, "For later", { messageId: "msg-later", attachments: [queued] });
  const received = () => new Map(commands.received.map(({ message }) => [message.id, message]));
  await until(() => received().size === 2);

  const [one, two] = [received().get("msg-one"), received().get("msg-two")];
  assert.deepEqual(one.files.map((f) => f.id), [first]);
  assert.deepEqual(two.files.map((f) => f.id), [second]);
  assert.notEqual(one.files[0].path, two.files[0].path, "same name, different files");
  assert.ok(two.text, "a message with only files says so");

  const [row] = await sql`select assignment from runs where id = ${env.run.id}`;
  const run = { id: env.run.id, sessionId: env.sessionId, assignment: row.assignment };
  assert.equal((await files.fileForRun(run, first))?.id, first);
  assert.equal(await files.fileForRun(run, queued), null, "a file of a message that only waits isn't the run's");

  await env.run.report({ type: "user-message-read", messageId: "msg-one" });
  assert.deepEqual((await detail(env)).messages.at(-1).attachments.map((f) => f.name), ["notes.txt"]);
  await env.run.report({ type: "user-message-read", messageId: "msg-two" }, { type: "run-finished", status: "completed" });
  commands.close();

  const snapshot = await detail(env);
  const [{ assignment }] = await sql`select assignment from runs where id = ${snapshot.activeRun.id}`;
  const paths = Object.fromEntries(assignment.files.map((f) => [f.id, f.path]));
  assert.equal(paths[first], one.files[0].path, "the next run finds them under the same names");
  assert.equal(paths[second], two.files[0].path);
});
