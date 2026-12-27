import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Task sessions (docs/task-sessions.md): a task's assignee, a member, starts one
// of their managers on it in a conversation that belongs to the task
// (docs/user-ownership.md §4). Run against the test server
// with a worker of its own and the scripted runtime enabled for both, like
// the subagents suite:
//
//   npm run dev:test -w app
//   APEX_BACKEND_URL=http://localhost:3001 APEX_WORKER_ID=test-worker \
//   APEX_ENABLE_SCRIPTED_RUNTIME=1 npm run dev -w worker
//   APEX_TEST_URL=http://localhost:3001 npm run test:task-sessions -w app
//
// The scripted runtime reads its script from the brief's <task> block, so a
// task's description is what its manager does.
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });

test("task sessions", { timeout: 300_000 }, async (t) => {
  const workspaceIds = [];
  const userIds = [];

  async function api(path, { cookie, workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(
      new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl),
      {
        method,
        headers: { "Content-Type": "application/json", Cookie: cookie },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }
    );
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  }

  async function signUp(name) {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name,
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
    const { user } = JSON.parse(text);
    userIds.push(user.id);
    return { cookie: setCookie.split(";")[0], id: user.id };
  }

  async function waitFor(label, fn, timeout = 60_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  const script = (steps) => JSON.stringify(steps);

  const alice = await signUp("Alice Liddell");
  const bob = await signUp("Bob");

  try {
    const { workspace } = await api("/workspaces", {
      cookie: alice.cookie,
      method: "POST",
      body: { name: `Task sessions ${randomUUID()}` },
      status: 201,
    });
    workspaceIds.push(workspace.id);
    const ws = workspace.slug;
    await api("/members", {
      cookie: alice.cookie,
      workspace: ws,
      method: "POST",
      body: { userId: bob.id, role: "member" },
      status: 201,
    });

    const { runtimes } = await api("/runtimes", { cookie: alice.cookie });
    const runtime = runtimes.find((item) => item.id === "scripted");
    assert.ok(runtime, "The scripted runtime must be enabled for these tests");
    // Agents are each member's own (docs/user-ownership.md §3): Alice and Bob
    // each set up a manager and a worker.
    const createAgent = async (member, name, role) =>
      (
        await api("/agents", {
          cookie: member.cookie,
          workspace: ws,
          method: "POST",
          body: {
            name,
            role,
            instructions: "Scripted test agent.",
            runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }],
          },
          status: 201,
        })
      ).agent;
    const manager = await createAgent(alice, "Task manager", "manager");
    const worker = await createAgent(alice, "Task worker", "worker");
    const bobManager = await createAgent(bob, "Bob's manager", "manager");
    await createAgent(bob, "Bob's worker", "worker");

    const createTask = async (title, extra = {}, cookie = alice.cookie) =>
      await api("/tasks", {
        cookie,
        workspace: ws,
        method: "POST",
        body: { title, ...extra },
        status: 201,
      });
    const getTask = (id, cookie = alice.cookie) => api(`/tasks/${id}`, { cookie, workspace: ws });
    const settled = (id) =>
      waitFor("the task's manager to finish", async () => {
        const detail = await getTask(id);
        return detail.session && ["completed", "failed", "cancelled"].includes(detail.session.state)
          ? detail
          : null;
      });
    /** Alice assigns herself and starts her default manager at once. */
    const mine = { assigneeId: alice.id, startSession: true };

    await t.test("assigning yourself with startSession starts your manager in the task's session", async () => {
      const { task } = await createTask("Write the brief", { status: "todo" });
      assert.equal((await getTask(task.id)).session, null);
      await api(`/tasks/${task.id}`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "PATCH",
        body: {
          description: script([
            { tool: "comment_on_task", input: { task: task.number, body: "Brief drafted." } },
            { tool: "update_task", input: { task: task.number, status: "in_review" } },
            { reply: "The brief is ready for review." },
          ]),
        },
      });

      const assigned = await api(`/tasks/${task.id}`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "PATCH",
        body: mine,
      });
      assert.equal(assigned.start?.status, "started", JSON.stringify(assigned.start));
      assert.equal(assigned.task.assigneeId, alice.id);
      assert.equal(assigned.task.status, "in_progress");
      const kinds = assigned.activity.map((entry) => entry.kind);
      assert.deepEqual(kinds, ["assignee", "status", "session"]);
      assert.deepEqual(
        { id: assigned.activity[0].to.id, name: assigned.activity[0].to.name },
        { id: alice.id, name: "Alice Liddell" }
      );
      const sessionId = assigned.start.session.id;
      assert.equal(assigned.activity.at(-1).sessionId, sessionId);
      assert.equal(assigned.start.session.userId, alice.id);
      assert.equal(assigned.start.session.agentId, manager.id);

      const done = await settled(task.id);
      assert.equal(done.session.state, "completed");
      assert.equal(done.session.id, sessionId);
      assert.equal(done.task.status, "in_review");
      const comment = done.activity.find((entry) => entry.kind === "comment");
      assert.equal(comment.body, "Brief drafted.");
      assert.equal(comment.actor.kind, "agent");
      assert.equal(comment.actor.sessionId, sessionId);

      const { session } = await api(`/sessions/${sessionId}`, { cookie: alice.cookie, workspace: ws });
      assert.equal(session.kind, "task");
      assert.deepEqual(session.task, { id: task.id, number: task.number, title: task.title });
      assert.equal(session.messages[0].kind, "task-assignment");
      assert.match(session.messages[0].versions[0], /handed to you by Alice Liddell, its assignee/);
      assert.match(session.messages[0].versions[0], new RegExp(`<task number="${task.number}"`));
      assert.equal(session.messages.at(-1).versions[0], "The brief is ready for review.");

      // A task's conversation is on nobody's sidebar.
      const sidebar = await api("/sessions", { cookie: alice.cookie, workspace: ws });
      assert.ok(!sidebar.sessions.some((s) => s.id === sessionId));
      // The board knows the task's manager is done.
      const board = await api("/tasks", { cookie: alice.cookie, workspace: ws });
      assert.equal(board.sessions[task.id].state, "completed");

      // The run's environment names the task.
      const [run] = await sql`select assignment from runs where session_id = ${sessionId}`;
      assert.match(run.assignment.environment, new RegExp(`You work on task #${task.number}`));
      // Only one session per task: the conversation belongs to it.
      await api(`/sessions/${sessionId}`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "DELETE",
        status: 409,
      });
    });

    await t.test("tasks are assigned to members, never to agents", async () => {
      await api("/tasks", {
        cookie: alice.cookie,
        workspace: ws,
        method: "POST",
        body: { title: "Agent assignee", assigneeId: manager.id },
        status: 400,
      });
      const outsider = await signUp("Outsider");
      await api("/tasks", {
        cookie: alice.cookie,
        workspace: ws,
        method: "POST",
        body: { title: "Outsider assignee", assigneeId: outsider.id },
        status: 400,
      });
    });

    await t.test("assigning records the assignee; only the assignee starts a manager", async () => {
      // Alice gives the task to Bob: nothing starts, even with startSession.
      const { task, start } = await createTask("Bob's task", {
        description: script([{ reply: "On it, Bob." }]),
        assigneeId: bob.id,
        startSession: true,
      });
      assert.equal(start, undefined);
      assert.equal(task.assigneeId, bob.id);
      assert.equal((await getTask(task.id)).session, null);

      // Alice can't start a manager on Bob's task, and Bob can't use Alice's.
      const refused = await api(`/tasks/${task.id}/session`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "POST",
        status: 403,
      });
      assert.match(refused.error, /assigned to someone else|assignee/i);
      await api(`/tasks/${task.id}/session`, {
        cookie: bob.cookie,
        workspace: ws,
        method: "POST",
        body: { agentId: manager.id },
        status: 400,
      });

      // Bob starts his own default manager, with his model secrets.
      const started = await api(`/tasks/${task.id}/session`, {
        cookie: bob.cookie,
        workspace: ws,
        method: "POST",
        status: 202,
      });
      assert.equal(started.session.userId, bob.id);
      assert.equal(started.session.agentId, bobManager.id);
      const done = await settled(task.id);
      const [owner] = await sql`select user_id from sessions where id = ${done.session.id}`;
      assert.equal(owner.user_id, bob.id, "the task's session runs as its assignee");
    });

    await t.test("every member follows the task's session; only its assignee writes in it", async () => {
      const { task } = await createTask("Shared conversation", {
        description: script([{ reply: "Started." }]),
        ...mine,
      });
      const first = await settled(task.id);
      const sessionId = first.session.id;

      // Bob reads it, but writing in it is the assignee's.
      const { session } = await api(`/sessions/${sessionId}`, { cookie: bob.cookie, workspace: ws });
      assert.equal(session.kind, "task");
      await api(`/sessions/${sessionId}/runs`, {
        cookie: bob.cookie,
        workspace: ws,
        method: "POST",
        body: { message: script([{ reply: "Hello Bob." }]) },
        status: 403,
      });

      // Alice writes in it.
      await api(`/sessions/${sessionId}/runs`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "POST",
        body: { message: script([{ reply: "Hello Alice." }]) },
        status: 202,
      });
      await waitFor("Alice's reply", async () => {
        const { session: current } = await api(`/sessions/${sessionId}`, {
          cookie: alice.cookie,
          workspace: ws,
        });
        return !current.activeRun && current.messages.at(-1)?.versions[0] === "Hello Alice.";
      });

      // Reassigned to Bob, the conversation is his to write in, with his manager.
      await api(`/tasks/${task.id}`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "PATCH",
        body: { assigneeId: bob.id },
      });
      await api(`/sessions/${sessionId}/runs`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "POST",
        body: { message: script([{ reply: "Still me?" }]) },
        status: 403,
      });
      await api(`/sessions/${sessionId}/runs`, {
        cookie: bob.cookie,
        workspace: ws,
        method: "POST",
        body: { message: script([{ reply: "Hello Bob." }]) },
        status: 202,
      });
      await waitFor("Bob's reply", async () => {
        const { session: current } = await api(`/sessions/${sessionId}`, {
          cookie: bob.cookie,
          workspace: ws,
        });
        return !current.activeRun && current.messages.at(-1)?.versions[0] === "Hello Bob.";
      });
      const [owner] = await sql`select user_id, agent_id from sessions where id = ${sessionId}`;
      assert.equal(owner.user_id, bob.id);
      assert.equal(owner.agent_id, bobManager.id);
      // It isn't on Bob's sidebar either.
      const sidebar = await api("/sessions", { cookie: bob.cookie, workspace: ws });
      assert.ok(!sidebar.sessions.some((s) => s.id === sessionId));
    });

    await t.test("Start runs one manager at a time and hands the task over again", async () => {
      const { task } = await createTask("Long task", {
        description: script([{ sleep: 3000 }, { reply: "Slept." }]),
      });
      // Start on an unassigned task assigns it to whoever starts it.
      const started = await api(`/tasks/${task.id}/session`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "POST",
        body: { agentId: manager.id, message: "Take your time." },
        status: 202,
      });
      assert.equal(started.task.assigneeId, alice.id, "Start assigns the task to whoever starts it");
      assert.ok(started.activity.some((entry) => entry.kind === "session"));
      const busy = await api(`/tasks/${task.id}/session`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "POST",
        status: 409,
      });
      assert.equal(busy.session.id, started.session.id);
      await settled(task.id);

      await api(`/tasks/${task.id}/session`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "POST",
        status: 202,
      });
      await settled(task.id);
      const { session } = await api(`/sessions/${started.session.id}`, {
        cookie: alice.cookie,
        workspace: ws,
      });
      const briefs = session.messages.filter((m) => m.kind === "task-assignment");
      assert.equal(briefs.length, 2);
      assert.match(briefs[0].versions[0], /Note by Alice Liddell:\nTake your time\./);
      assert.match(briefs[1].versions[0], /handed to you again by Alice Liddell/);
    });

    await t.test("assigning without startSession starts nothing", async () => {
      const { task, start } = await createTask("Quiet task", { assigneeId: alice.id });
      assert.equal(start, undefined);
      const quiet = await api(`/tasks/${task.id}`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "PATCH",
        body: { assigneeId: bob.id, startSession: false },
      });
      assert.equal(quiet.start, undefined);
      assert.equal(quiet.task.assigneeId, bob.id);
      assert.equal((await getTask(task.id)).session, null);
    });

    await t.test("the task's manager spawns subagents and is woken", async () => {
      const { task } = await createTask("Delegate it");
      await api(`/tasks/${task.id}`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "PATCH",
        body: {
          description: script([
            {
              tool: "spawn_subagents",
              input: {
                subagents: [
                  { agent: worker.name, title: "Research", prompt: script([{ reply: "Found it." }]) },
                ],
              },
            },
            { reply: "Delegated." },
          ]),
          ...mine,
        },
      });
      const sessionId = (await getTask(task.id)).session.id;
      const woken = await waitFor(
        "the wake run",
        async () => {
          const { session } = await api(`/sessions/${sessionId}`, {
            cookie: alice.cookie,
            workspace: ws,
          });
          return !session.activeRun &&
            session.messages.some((m) => m.kind === "subagent-report") &&
            session.messages.at(-1).role === "assistant"
            ? session
            : null;
        },
        90_000
      );
      assert.equal(woken.subagents.length, 1);
      assert.equal(woken.subagents[0].status, "completed");
      const runs = await sql`select trigger from runs where session_id = ${sessionId} order by created_at`;
      assert.deepEqual(
        runs.map((r) => r.trigger),
        ["user", "wake"]
      );
      // The subagent ran one of the assignee's workers, as the assignee.
      const [child] = await sql`select user_id, agent_id from sessions where id = ${woken.subagents[0].sessionId}`;
      assert.equal(child.user_id, alice.id);
      assert.equal(child.agent_id, worker.id);
      // Another member reads the subagent's transcript too.
      const read = await api(`/sessions/${woken.subagents[0].sessionId}`, {
        cookie: bob.cookie,
        workspace: ws,
      });
      assert.equal(read.session.kind, "subagent");
      // A subagent moves the task along; it never takes it from its assignee.
      assert.equal((await getTask(task.id)).task.assigneeId, alice.id);
    });

    await t.test("deleting the task deletes its session", async () => {
      const { task } = await createTask("Short-lived", {
        description: script([{ reply: "Bye." }]),
        ...mine,
      });
      const { session } = await settled(task.id);
      await api(`/tasks/${task.id}`, {
        cookie: alice.cookie,
        workspace: ws,
        method: "DELETE",
        status: 204,
      });
      await api(`/sessions/${session.id}`, { cookie: alice.cookie, workspace: ws, status: 404 });
      const rows = await sql`select id from sessions where id = ${session.id}`;
      assert.equal(rows.length, 0);
    });
  } finally {
    if (workspaceIds.length) {
      await sql.begin(async (tx) => {
        await tx`delete from sessions where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from tasks where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from agents where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from workspaces where id in ${tx(workspaceIds)}`;
      });
    }
    if (userIds.length) await sql`delete from users where id in ${sql(userIds)}`;
  }
});
