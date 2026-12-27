import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// The inbox's producers: the backend events that write inbox items, and only
// those. Reading, marking and archiving are covered by tests/auth.test.mjs;
// this suite checks what lands in whose inbox when
//
//   - an agent (not the user) moves a task to `in_review` or `done`,
//   - a run of the user's chat session fails,
//   - a task comment `@`-names a workspace member.
//
// Runs against the test server with the scripted runtime enabled (the same
// setup as tests/subagents.test.mjs):
//
//   npm run db:test -w app
//   npm run dev:test -w app
//   APEX_BACKEND_URL=http://localhost:3001 APEX_WORKER_ID=test-worker \
//   APEX_ENABLE_SCRIPTED_RUNTIME=1 npm run dev -w worker
//   APEX_TEST_URL=http://localhost:3001 npm run test:inbox -w app
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });

test("backend events fill the inbox of the user they concern", { timeout: 240_000 }, async (t) => {
  const workspaceIds = [];
  const userIds = [];
  const PASSWORD = "test-password-123";

  async function signUp(name) {
    const email = `inbox-${randomUUID()}@example.com`;
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD, name }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const cookie = (response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie")).split(";")[0];
    const { user } = JSON.parse(text);
    userIds.push(user.id);
    return { email, userId: user.id, cookie, name };
  }

  async function api(path, { cookie, workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, response };
  }

  async function createWorkspace(name) {
    const { data } = await api("/workspaces", { cookie: owner.cookie, method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  async function createManager(workspace) {
    const { data } = await api("/runtimes", { cookie: owner.cookie });
    const runtime = data.runtimes.find((item) => item.id === "scripted");
    assert.ok(runtime, "The scripted runtime must be enabled for these tests");
    const { data: created } = await api("/agents", {
      cookie: owner.cookie,
      workspace,
      method: "POST",
      body: {
        name: "Scripted manager",
        role: "manager",
        instructions: "Scripted test agent.",
        runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }],
      },
      status: 201,
    });
    return created.agent;
  }

  async function createSession(workspace, title) {
    const { data } = await api("/sessions", { cookie: owner.cookie, workspace, method: "POST", body: { title }, status: 201 });
    return data.session;
  }

  async function inbox(cookie, workspace) {
    return (await api("/inbox", { cookie, workspace })).data;
  }

  async function waitFor(label, fn, timeout = 90_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  const scriptMessage = (steps) => JSON.stringify(steps);

  const owner = await signUp("Inbox Tester");
  const bob = await signUp("Bob");

  try {
    const workspace = await createWorkspace(`Inbox test ${randomUUID()}`);
    const manager = await createManager(workspace.slug);
    // Bob joins the workspace directly, the way tests/auth.test.mjs adds its
    // second member; his inbox is the one a mention has to reach.
    await sql`insert into workspace_members (workspace_id, user_id, role)
      values (${workspace.id}, ${bob.userId}, 'member')`;

    const { data: created } = await api("/tasks", {
      cookie: owner.cookie,
      workspace: workspace.slug,
      method: "POST",
      body: { title: "Review the inbox", description: "Everything the producers write lands here." },
      status: 201,
    });
    const task = created.task;

    await t.test("an agent's status move notifies the session owner", async () => {
      const session = await createSession(workspace.slug, `Status move ${randomUUID()}`);
      await api(`/sessions/${session.id}/runs`, {
        cookie: owner.cookie,
        workspace: workspace.slug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            { tool: "update_task", input: { task: task.id, status: "in_review" } },
            { reply: "Moved." },
          ]),
        },
        status: 202,
      });

      const data = await waitFor("the review notification", async () => {
        const current = await inbox(owner.cookie, workspace.slug);
        return current.items.find((item) => item.kind === "review") ? current : null;
      });

      const item = data.items.find((entry) => entry.kind === "review");
      assert.equal(item.title, `Task #${task.number} "Review the inbox" is ready for review`);
      assert.equal(item.from, "Scripted manager");
      assert.equal(item.preview, "Everything the producers write lands here.");
      assert.equal(item.sessionId, session.id);
      assert.equal(item.unread, true);
      assert.equal(data.unread, 1);

      // Reading it (the route auth.test.mjs covers) clears the badge.
      await api("/inbox", {
        cookie: owner.cookie,
        workspace: workspace.slug,
        method: "PATCH",
        body: { action: "read-all" },
      });
      assert.equal((await inbox(owner.cookie, workspace.slug)).unread, 0);
    });

    await t.test("the same move made by the user does not notify", async () => {
      await api(`/tasks/${task.id}`, {
        cookie: owner.cookie,
        workspace: workspace.slug,
        method: "PATCH",
        body: { status: "done" },
      });
      const data = await inbox(owner.cookie, workspace.slug);
      assert.equal(data.items.length, 1); // still only the agent's review item
      assert.ok(!data.items.some((item) => item.kind === "done"));
    });

    await t.test("a failed run reports a failure with its error", async () => {
      const session = await createSession(workspace.slug, `Failing run ${randomUUID()}`);
      await api(`/sessions/${session.id}/runs`, {
        cookie: owner.cookie,
        workspace: workspace.slug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([{ error: "Scripted failure for the inbox." }]),
        },
        status: 202,
      });

      const data = await waitFor("the failure notification", async () => {
        const current = await inbox(owner.cookie, workspace.slug);
        return current.items.find((item) => item.kind === "failure") ? current : null;
      });

      const item = data.items.find((entry) => entry.kind === "failure");
      assert.equal(item.title, `Run failed: ${session.title}`);
      assert.equal(item.from, "Manager agent");
      assert.match(item.preview, /Scripted failure for the inbox\./);
      assert.equal(item.sessionId, session.id);
      // The chat's owner hears about it; Bob, who never ran anything, doesn't.
      assert.deepEqual((await inbox(bob.cookie, workspace.slug)).items, []);
    });

    await t.test("a comment's mention reaches the member it names, once", async () => {
      const before = (await inbox(owner.cookie, workspace.slug)).items.length;
      await api(`/tasks/${task.id}/comments`, {
        cookie: owner.cookie,
        workspace: workspace.slug,
        method: "POST",
        body: { body: "Ping @bob — @bob, please double-check. @nobody-else here." },
        status: 201,
      });

      const data = await waitFor("Bob's mention", async () => {
        const current = await inbox(bob.cookie, workspace.slug);
        return current.items.find((item) => item.kind === "mention") ? current : null;
      });
      const items = data.items.filter((item) => item.kind === "mention");
      assert.equal(items.length, 1); // @bob twice in one comment notifies once
      const [item] = items;
      assert.equal(item.title, `You were mentioned in task #${task.number} "Review the inbox"`);
      assert.equal(item.from, "Task comment");
      assert.match(item.preview, /^Ping @bob/);
      assert.match(item.body, /please double-check/);
      assert.equal(item.sessionId, undefined); // a user's comment has no session
      // The author doesn't hear about their own comment, only Bob does.
      assert.equal((await inbox(owner.cookie, workspace.slug)).items.length, before);
    });
  } finally {
    for (const id of workspaceIds) {
      await sql`delete from runs where session_id in (select id from sessions where workspace_id = ${id})`;
      await sql`delete from sessions where workspace_id = ${id}`;
      await sql`delete from tasks where workspace_id = ${id}`;
      await sql`delete from agents where workspace_id = ${id}`;
      await sql`delete from workspaces where id = ${id}`;
    }
    for (const id of userIds) {
      await sql`delete from users where id = ${id}`;
    }
  }
});
