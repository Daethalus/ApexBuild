import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";


// Run against the test server (`npm run dev:test`, test database migrated with
// `npm run db:test`) with a worker of its own and the scripted runtime enabled
// for both. The worker id keeps it apart from your development worker:
//
//   npm run dev:test -w app
//   APEX_BACKEND_URL=http://localhost:3001 APEX_WORKER_ID=test-worker \
//   APEX_ENABLE_SCRIPTED_RUNTIME=1 npm run dev -w worker
//   APEX_TEST_URL=http://localhost:3001 npm run test:subagents -w app
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });

test("platform tools and async subagents", { timeout: 240_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;
  let userId;

  async function api(path, { workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, response };
  }


  async function signUpForTests() {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name: "Integration test",
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
    const cookie = setCookie.split(";")[0];
    const { user } = JSON.parse(text);
    return { cookie, userId: user.id };
  }

  async function createWorkspace(name) {
    const { data } = await api("/workspaces", { method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  async function createAgent(workspaceSlug, name, role) {
    const { data } = await api("/runtimes");
    const runtime = data.runtimes.find((item) => item.id === "scripted");
    assert.ok(runtime, "The scripted runtime must be enabled for these tests");
    const { data: created } = await api("/agents", {
      workspace: workspaceSlug,
      method: "POST",
      body: {
        name,
        role,
        instructions: "Scripted test agent.",
        runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }],
      },
      status: 201,
    });
    return created.agent;
  }

  async function createSession(workspaceSlug) {
    const { data } = await api("/sessions", {
      workspace: workspaceSlug,
      method: "POST",
      body: { title: `Subagent test ${randomUUID()}` },
      status: 201,
    });
    return data.session.id;
  }

  async function session(workspaceSlug, sessionId) {
    return (await api(`/sessions/${sessionId}`, { workspace: workspaceSlug })).data.session;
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

  function scriptMessage(steps) {
    return JSON.stringify(steps);
  }

  ({ cookie: authCookie, userId } = await signUpForTests());

  try {
    const workspace = await createWorkspace(`Subagents test ${randomUUID()}`);
    const workspaceId = workspace.id;
    const workspaceSlug = workspace.slug;
    const manager = await createAgent(workspaceSlug, "Scripted manager", "manager");
    const worker = await createAgent(workspaceSlug, "Scripted worker", "worker");

    await t.test("manager platform tools work and are attributed to the agent", async () => {
      const { data: created } = await api("/tasks", {
        workspace: workspaceSlug,
        method: "POST",
        body: { title: "Prepare brief" },
        status: 201,
      });
      const taskId = created.task.id;
      // People create tasks; the manager only updates and comments on them.
      const { data: extraCreated } = await api("/tasks", {
        workspace: workspaceSlug,
        method: "POST",
        body: { title: "Created by a person", assigneeId: userId },
        status: 201,
      });
      const sessionId = await createSession(workspaceSlug);
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            { tool: "update_task", input: { task: taskId, status: "in_progress", priority: "high" } },
            { tool: "comment_on_task", input: { task: taskId, body: "Looking into it." } },
            { tool: "list_tasks", input: {} },
            { reply: "Done." },
          ]),
        },
        status: 202,
      });
      const detail = await waitFor("the manager reply", async () => {
        const current = await session(workspaceSlug, sessionId);
        return !current.activeRun && current.messages.some((m) => m.versions[0] === "Done.")
          ? current
          : null;
      });

      const assistant = detail.messages.find((m) => m.role === "assistant");
      const names = assistant.tools.map((tool) => tool.name);
      assert.deepEqual(names, ["update_task", "comment_on_task", "list_tasks"]);

      const updated = await api(`/tasks/${taskId}`, { workspace: workspaceSlug });
      assert.equal(updated.data.task.status, "in_progress");
      assert.equal(updated.data.task.priority, "high");
      const kinds = updated.data.activity.map((entry) => entry.kind);
      assert.ok(kinds.includes("comment"));
      assert.ok(
        updated.data.activity
          .filter((entry) => entry.kind !== "created")
          .every((entry) => entry.actor.kind === "agent")
      );

      const tasks = (await api("/tasks", { workspace: workspaceSlug })).data.tasks;
      const extra = tasks.find((task) => task.id === extraCreated.task.id);
      assert.ok(extra);
      // Tasks are assigned to people (docs/user-ownership.md §4).
      assert.equal(extra.assigneeId, userId);
      assert.equal(extra.title, "Created by a person");
    });

    await t.test("spawning a batch creates child sessions, a report and one wake run", async () => {
      const { data: created } = await api("/tasks", {
        workspace: workspaceSlug,
        method: "POST",
        body: { title: "Researcher task" },
        status: 201,
      });
      const taskId = created.task.id;
      const sessionId = await createSession(workspaceSlug);
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            {
              tool: "spawn_subagents",
              input: {
                subagents: [
                  {
                    agent: worker.name,
                    title: "First",
                    prompt: scriptMessage([
                      { tool: "comment_on_task", input: { task: taskId, body: "Working on it." } },
                      { reply: "ok 1" },
                    ]),
                    task: taskId,
                  },
                  { agent: worker.name, title: "Second", prompt: scriptMessage([{ reply: "ok 2" }]) },
                ],
              },
            },
            { reply: "Started two subagents." },
          ]),
        },
        status: 202,
      });

      const spawned = await waitFor("the subagents", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.subagents.length === 2 ? current : null;
      });
      assert.deepEqual(spawned.subagents.map((s) => s.title), ["First", "Second"]);

      const children = (await api("/sessions", { workspace: workspaceSlug })).data.sessions;
      for (const subagent of spawned.subagents) {
        assert.ok(!children.some((item) => item.id === subagent.sessionId), "child sessions stay hidden");
        await api(`/sessions/${subagent.sessionId}/runs`, {
          workspace: workspaceSlug,
          method: "POST",
          body: { message: "not allowed" },
          status: 409,
        });
        await api(`/sessions/${subagent.sessionId}`, { workspace: workspaceSlug, method: "DELETE", status: 409 });
      }

      const finished = await waitFor("both subagents to finish", async () => {
        const current = await session(workspaceSlug, sessionId);
        const done = current.subagents.every((s) => s.status !== "queued" && s.status !== "running");
        return done ? current : null;
      }, 90_000);
      assert.deepEqual(finished.subagents.map((s) => s.status), ["completed", "completed"]);

      const reported = await waitFor("the report message", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.find((m) => m.kind === "subagent-report") ? current : null;
      }, 90_000);
      const report = reported.messages.find((m) => m.kind === "subagent-report");
      assert.equal(report.report.subagents.length, 2);
      assert.equal(report.report.continued, true);

      await waitFor("the wake run to finish", async () => {
        const current = await session(workspaceSlug, sessionId);
        return !current.activeRun &&
          current.messages.some((m) => m.role === "assistant" && m.versions[0].includes("Scripted agent"))
          ? current
          : null;
      }, 90_000);
      const [{ n }] = await sql`select count(*) as n from runs
        where session_id = ${sessionId} and trigger = 'wake'`;
      assert.equal(n, 1);

      const task = (await api(`/tasks/${taskId}`, { workspace: workspaceSlug })).data;
      // A subagent moves the task along; it never becomes its assignee.
      assert.equal(task.task.assigneeId, null);
      assert.equal(task.task.status, "in_progress");
      const subagentActivity = task.activity.filter((entry) => entry.kind === "subagent");
      assert.ok(subagentActivity.length >= 2, "queued and finished activity is recorded");
      assert.ok(task.activity.some((entry) => entry.kind === "comment" && entry.actor.kind === "agent"));
    });

    await t.test("a worker cannot create tasks", async () => {
      const sessionId = await createSession(workspaceSlug);
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            {
              tool: "spawn_subagents",
              input: {
                subagents: [
                  {
                    agent: worker.name,
                    title: "Tries to create",
                    prompt: scriptMessage([{ tool: "create_task", input: { title: "Nope" } }]),
                  },
                ],
              },
            },
            { reply: "Started." },
          ]),
        },
        status: 202,
      });
      const failed = await waitFor("the failing subagent", async () => {
        const current = await session(workspaceSlug, sessionId);
        const subagent = current.subagents[0];
        return subagent && subagent.status === "failed" ? current : null;
      }, 90_000);
      assert.match(failed.subagents[0].error, /no tool "create_task"/i);
      const tasks = (await api("/tasks", { workspace: workspaceSlug })).data.tasks;
      assert.ok(!tasks.some((task) => task.title === "Nope"));
    });

    await t.test("a manager cannot create tasks either", async () => {
      const sessionId = await createSession(workspaceSlug);
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            { tool: "create_task", input: { title: "Nope from the manager" } },
            { reply: "Done." },
          ]),
        },
        status: 202,
      });
      const failed = await waitFor("the failed manager run", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.lastRun?.status === "failed" ? current : null;
      }, 90_000);
      assert.match(failed.lastRun.error ?? "", /no tool "create_task"/i);
      const tasks = (await api("/tasks", { workspace: workspaceSlug })).data.tasks;
      assert.ok(!tasks.some((task) => task.title === "Nope from the manager"));
    });

    await t.test("spawn limits reject oversized batches and too many active subagents", async () => {
      const sessionId = await createSession(workspaceSlug);
      const five = Array.from({ length: 5 }, (_, i) => ({
        agent: worker.name,
        title: `Limit ${i + 1}`,
        prompt: scriptMessage([{ reply: `ok ${i + 1}` }]),
      }));
      const four = Array.from({ length: 4 }, (_, i) => ({
        agent: worker.name,
        title: `Over ${i + 1}`,
        prompt: scriptMessage([{ reply: "never" }]),
      }));
      const six = Array.from({ length: 6 }, (_, i) => ({
        agent: worker.name,
        title: `Six ${i + 1}`,
        prompt: scriptMessage([{ reply: "never" }]),
      }));
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            { tool: "spawn_subagents", input: { subagents: five } },
            { tool: "spawn_subagents", input: { subagents: four } },
            { tool: "spawn_subagents", input: { subagents: six } },
            { reply: "Tried to spawn." },
          ]),
        },
        status: 202,
      });

      const detail = await waitFor("the limit replies", async () => {
        const current = await session(workspaceSlug, sessionId);
        const assistant = current.messages.find((m) => m.role === "assistant");
        // Wait for all three calls to be settled, not just present: a state of
        // `input-available` means the tool is still running.
        return assistant?.tools?.length === 3 &&
          assistant.tools.every((tool) => tool.state !== "input-available")
          ? current
          : null;
      }, 60_000);
      const assistant = detail.messages.find((m) => m.role === "assistant");
      assert.equal(assistant.tools[0].state, "output-available");
      assert.equal(assistant.tools[1].state, "output-error");
      assert.equal(assistant.tools[2].state, "output-error");
      assert.match(String(assistant.tools[1].errorText), /active subagents/i);
      assert.equal(detail.subagents.length, 5);
    });

    await t.test("Stop all cancels active subagents and suppresses the report", async () => {
      const sessionId = await createSession(workspaceSlug);
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            {
              tool: "spawn_subagents",
              input: {
                subagents: [
                  {
                    agent: worker.name,
                    title: "Slow",
                    prompt: scriptMessage([{ sleep: 10_000 }, { reply: "too late" }]),
                  },
                ],
              },
            },
            { reply: "Started." },
          ]),
        },
        status: 202,
      });
      const active = await waitFor("the subagent to start", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.subagents[0]?.status === "running" ? current : null;
      }, 30_000);
      const subagentId = active.subagents[0].id;
      await api(`/sessions/${sessionId}/stop`, { workspace: workspaceSlug, method: "POST", status: 202 });

      const stopped = await waitFor("the subagent to stop", async () => {
        const current = await session(workspaceSlug, sessionId);
        const subagent = current.subagents[0];
        return subagent.status === "cancelled" || subagent.status === "failed" ? current : null;
      }, 30_000);
      // Give the sweeper a few ticks: a suppressed batch must not wake the manager.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const after = await session(workspaceSlug, sessionId);
      assert.ok(!after.messages.some((m) => m.kind === "subagent-report"));
      const [{ n }] = await sql`select count(*) as n from runs
        where session_id = ${sessionId} and trigger = 'wake'`;
      assert.equal(n, 0);
      const [row] = await sql`select delivery from subagents where id = ${subagentId}`;
      assert.equal(row.delivery, "suppressed");
      assert.ok(stopped);
    });

    await t.test("cancelling one subagent still wakes the manager", async () => {
      const sessionId = await createSession(workspaceSlug);
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            {
              tool: "spawn_subagents",
              input: {
                subagents: [
                  {
                    agent: worker.name,
                    title: "Cancel me",
                    prompt: scriptMessage([{ sleep: 10_000 }, { reply: "too late" }]),
                  },
                ],
              },
            },
            { reply: "Started." },
          ]),
        },
        status: 202,
      });
      const active = await waitFor("the subagent to start", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.subagents[0]?.status === "running" ? current : null;
      }, 30_000);
      await api(`/sessions/${sessionId}/subagents/${active.subagents[0].id}/cancel`, {
        workspace: workspaceSlug,
        method: "POST",
        status: 202,
      });
      const reported = await waitFor("the wake report", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.find((m) => m.kind === "subagent-report") ? current : null;
      }, 60_000);
      assert.equal(reported.messages.find((m) => m.kind === "subagent-report").report.continued, true);
    });

    await t.test("a failure is escalated at once, and the manager can retry it", async () => {
      const sessionId = await createSession(workspaceSlug);
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            {
              tool: "spawn_subagents",
              input: {
                subagents: [
                  { agent: worker.name, title: "Breaks", prompt: scriptMessage([{ error: "boom" }]) },
                  {
                    agent: worker.name,
                    title: "Slow",
                    prompt: scriptMessage([{ sleep: 8_000 }, { reply: "slow done" }]),
                  },
                ],
              },
            },
            { reply: "Started." },
          ]),
        },
        status: 202,
      });

      // The failure reaches the manager while the other subagent still runs.
      const escalated = await waitFor("the early failure report", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.find((m) => m.kind === "subagent-report") ? current : null;
      }, 60_000);
      const early = escalated.messages.find((m) => m.kind === "subagent-report");
      assert.equal(early.report.stillRunning, 1);
      assert.deepEqual(early.report.subagents.map((s) => [s.title, s.status, s.error]), [["Breaks", "failed", "boom"]]);
      assert.match(early.versions[0], /retry_subagent/);
      const broken = escalated.subagents.find((s) => s.title === "Breaks");
      assert.equal(broken.attempts, 1);
      assert.equal(escalated.subagents.find((s) => s.title === "Slow").status, "running");

      await waitFor("the wake run to end", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.activeRun ? null : current;
      }, 60_000);

      // The manager decides to retry it; the note carries the next script.
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([
            {
              tool: "retry_subagent",
              input: { id: broken.id, note: scriptMessage([{ reply: "second try ok" }]) },
            },
            { reply: "Retrying." },
          ]),
        },
        status: 202,
      });

      const done = await waitFor("the batch's report after the retry", async () => {
        const current = await session(workspaceSlug, sessionId);
        const reports = current.messages.filter((m) => m.kind === "subagent-report");
        return reports.length === 2 ? current : null;
      }, 90_000);
      const retried = done.subagents.find((s) => s.id === broken.id);
      assert.equal(retried.status, "completed");
      assert.equal(retried.attempts, 2);
      const last = done.messages.filter((m) => m.kind === "subagent-report").at(-1);
      assert.equal(last.report.stillRunning, undefined);
      assert.deepEqual(last.report.subagents.map((s) => s.title).sort(), ["Breaks", "Slow"]);
      assert.match(last.versions[0], /All subagents of 1 batch you started have finished/);
      assert.match(last.versions[0], /second try ok/);
      assert.match(last.versions[0], /slow done/);

      // The retry ran on the subagent's own session, after the failed attempt.
      const child = await session(workspaceSlug, broken.sessionId);
      const users = child.messages.filter((m) => m.role === "user");
      assert.equal(users.length, 2);
      assert.match(users[1].versions[0], /stopped with an error: boom/);
      assert.equal(child.messages.at(-1).versions[0], "second try ok");
    });

    await t.test("the tool endpoint validates, authorizes and deduplicates calls", async () => {
      const { data: created } = await api("/tasks", {
        workspace: workspaceSlug,
        method: "POST",
        body: { title: "Mutable task" },
        status: 201,
      });
      const taskId = created.task.id;
      const sessionId = await createSession(workspaceSlug);
      const runId = `run-test-${randomUUID()}`;
      const token = `token-${randomUUID()}`;
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const assignment = {
        runId,
        sessionId,
        prompt: "",
        history: [],
        agent: { id: manager.id, name: manager.name, instructions: "", runtimes: [] },
        role: "manager",
        environment: "",
        tools: [
          { name: "update_task", description: "", inputSchema: { type: "object" } },
          { name: "create_task", description: "", inputSchema: { type: "object" } },
        ],
      };
      await sql`insert into runs (id, session_id, status, token_hash, assignment, lease_expires_at)
        values (${runId}, ${sessionId}, 'running', ${tokenHash}, ${sql.json(assignment)}, now() + 3600000)`;

      const call = (name, body, bearer = token) =>
        fetch(new URL(`/api/runner/runs/${runId}/tools/${name}`, baseUrl), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bearer}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });

      assert.equal((await call("create_task", { callId: "x", input: {} }, "wrong")).status, 404);

      const unknown = await call("not_a_tool", { callId: "c0", input: {} });
      assert.equal(unknown.status, 200);
      assert.equal((await unknown.json()).isError, true);

      const malformed = await call("update_task", { callId: "", input: {} });
      assert.equal(malformed.status, 400);

      // Managers no longer have create_task: even an assignment that lists it
      // is refused by the backend, and nothing is created.
      const denied = await call("create_task", {
        callId: "manager-create",
        input: { title: "Blocked by role" },
      });
      const deniedBody = await denied.json();
      assert.equal(deniedBody.isError, true);
      assert.match(deniedBody.content, /manager role can't call "create_task"/i);
      const [{ n: blocked }] = await sql`select count(*) as n from tasks
        where workspace_id = ${workspaceId} and title = 'Blocked by role'`;
      assert.equal(blocked, 0);

      const first = await call("update_task", {
        callId: "same-call",
        input: { task: taskId, title: "Idempotent update" },
      });
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      assert.equal(firstBody.isError, false);

      const retry = await call("update_task", {
        callId: "same-call",
        input: { task: taskId, title: "Idempotent update" },
      });
      assert.deepEqual(await retry.json(), firstBody);
      const [{ n: updated }] = await sql`select count(*) as n from tasks
        where workspace_id = ${workspaceId} and title = 'Idempotent update'`;
      assert.equal(updated, 1);
      const [{ n: stored }] = await sql`select count(*) as n from run_tool_calls
        where run_id = ${runId}`;
      assert.equal(stored, 1);

      const invalid = await call("update_task", {
        callId: "bad-input",
        input: { task: taskId, title: 123 },
      });
      const invalidBody = await invalid.json();
      assert.equal(invalidBody.isError, true);
      assert.match(invalidBody.content, /title/i);

      await sql`update runs set status = 'completed' where id = ${runId}`;
      assert.equal(
        (await call("update_task", { callId: "ended", input: { task: taskId, title: "No" } })).status,
        410
      );

      // A worker's assignment never has create_task either; if it lists one,
      // the backend still refuses the role.
      const workerSessionId = await createSession(workspaceSlug);
      const workerRunId = `run-test-${randomUUID()}`;
      const workerToken = `token-${randomUUID()}`;
      const workerAssignment = {
        ...assignment,
        runId: workerRunId,
        sessionId: workerSessionId,
        role: "worker",
        tools: [{ name: "create_task", description: "", inputSchema: { type: "object" } }],
      };
      await sql`insert into runs (id, session_id, status, token_hash, assignment, lease_expires_at)
        values (${workerRunId}, ${workerSessionId}, 'running',
          ${createHash("sha256").update(workerToken).digest("hex")},
          ${sql.json(workerAssignment)}, now() + 3600000)`;
      const workerDenied = await fetch(
        new URL(`/api/runner/runs/${workerRunId}/tools/create_task`, baseUrl),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${workerToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ callId: "w1", input: { title: "Nope" } }),
        }
      );
      const workerDeniedBody = await workerDenied.json();
      assert.equal(workerDeniedBody.isError, true);
      assert.match(workerDeniedBody.content, /worker role/i);
    });

    await t.test("the tool endpoint rejects an unknown token", async () => {
      const response = await fetch(new URL("/api/runner/runs/not-a-run/tools/list_tasks", baseUrl), {
        method: "POST",
        headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
        body: JSON.stringify({ callId: "c1", input: {} }),
      });
      assert.equal(response.status, 404);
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
    if (userId) await sql`delete from users where id = ${userId}`;
  }
});
