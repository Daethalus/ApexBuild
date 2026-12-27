import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// The sidebar's session list reports what each session is doing:
// `GET /api/workspaces/{slug}/sessions` carries the run that is queued or
// running (`activeRun`) and how the last run ended (`lastRun`). The last
// result stays after the session is opened, and a new run replaces it.
// Runs against the
// test server with the scripted runtime enabled (the same setup as
// tests/subagents.test.mjs):
//
//   npm run db:test -w app
//   npm run dev:test -w app
//   APEX_BACKEND_URL=http://localhost:3001 APEX_WORKER_ID=test-worker \
//   APEX_ENABLE_SCRIPTED_RUNTIME=1 npm run dev -w worker
//   APEX_TEST_URL=http://localhost:3001 npm run test:session-status -w app
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });

test("the session list shows the active run and how the last run ended", { timeout: 240_000 }, async (t) => {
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
    return data.workspace.slug;
  }

  async function createAgent(workspace, name, role) {
    const { data } = await api("/runtimes");
    const runtime = data.runtimes.find((item) => item.id === "scripted");
    assert.ok(runtime, "The scripted runtime must be enabled for these tests");
    const { data: created } = await api("/agents", {
      workspace,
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

  async function createManager(workspace) {
    return createAgent(workspace, "Scripted manager", "manager");
  }

  async function createWorker(workspace) {
    return createAgent(workspace, "Scripted worker", "worker");
  }

  async function createSession(workspace) {
    const { data } = await api("/sessions", {
      workspace,
      method: "POST",
      body: { title: `Status test ${randomUUID()}` },
      status: 201,
    });
    return data.session;
  }

  /** The one workspace's session, as the sidebar's list would see it. */
  async function listEntry(workspace, sessionId) {
    const { data } = await api("/sessions", { workspace });
    return data.sessions.find((s) => s.id === sessionId) ?? null;
  }

  async function getSession(workspace, sessionId) {
    return (await api(`/sessions/${sessionId}`, { workspace })).data.session;
  }

  /** Start a manager turn that spawns `subagents` and then ends. */
  async function spawnBatch(workspace, sessionId, agentId, subagents, steps = []) {
    return api(`/sessions/${sessionId}/runs`, {
      workspace,
      method: "POST",
      body: {
        agentId,
        message: scriptMessage([
          { tool: "spawn_subagents", input: { subagents } },
          ...steps,
        ]),
      },
      status: 202,
    });
  }

  /** Wait for the manager to finish a turn while its batch is still outstanding. */
  async function waitForWaiting(workspace, sessionId) {
    return waitFor("the session to wait for subagents", async () => {
      const entry = await listEntry(workspace, sessionId);
      return entry && !entry.activeRun && entry.waitingForSubagents === true ? entry : null;
    });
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

  ({ cookie: authCookie, userId } = await signUpForTests());

  try {
    const workspace = await createWorkspace(`Status test ${randomUUID()}`);
    const manager = await createManager(workspace);
    const worker = await createWorker(workspace);

    await t.test("a run appears active, then its result stays after opening the session", async () => {
      const session = await createSession(workspace);
      assert.equal(session.activeRun, null);
      assert.equal(session.lastRun, null);

      await api(`/sessions/${session.id}/runs`, {
        workspace,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage([{ sleep: 3000 }, { reply: "Slowly done." }]),
        },
        status: 202,
      });

      // While the run works, the list shows it as active and no finished
      // result yet.
      const active = await waitFor("the run to become active", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry?.activeRun ? entry : null;
      });
      assert.ok(["queued", "running"].includes(active.activeRun.status));
      assert.equal(active.lastRun, null);

      const finished = await waitFor("the run to finish", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry && !entry.activeRun && entry.lastRun?.status === "completed"
          ? entry
          : null;
      });
      assert.equal(finished.lastRun.status, "completed");

      // Opening the session leaves the result in place: the sidebar keeps
      // showing how the last run ended.
      const detail = (await api(`/sessions/${session.id}`, { workspace })).data.session;
      assert.equal(detail.lastRun?.status, "completed");
      const afterView = await listEntry(workspace, session.id);
      assert.equal(afterView.activeRun, null);
      assert.equal(afterView.lastRun?.status, "completed");
    });

    await t.test("a new run replaces the last result", async () => {
      const session = await createSession(workspace);
      const first = await api(`/sessions/${session.id}/runs`, {
        workspace,
        method: "POST",
        body: { agentId: manager.id, message: scriptMessage([{ reply: "First." }]) },
        status: 202,
      });
      await waitFor("the first run to finish", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry?.lastRun?.status === "completed" && !entry.activeRun ? entry : null;
      });

      const second = await api(`/sessions/${session.id}/runs`, {
        workspace,
        method: "POST",
        body: { agentId: manager.id, message: scriptMessage([{ sleep: 2000 }, { reply: "Second." }]) },
        status: 202,
      });
      assert.notEqual(first.data.run.id, second.data.run.id);

      // The active run takes the icon's place, and the old result is gone.
      const active = await waitFor("the second run to become active", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry?.activeRun ? entry : null;
      });
      assert.equal(active.lastRun, null);

      const finished = await waitFor("the second run to finish", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry?.lastRun?.id === second.data.run.id ? entry : null;
      });
      assert.equal(finished.lastRun.status, "completed");
      assert.equal(finished.activeRun, null);
    });

    await t.test("failed and cancelled runs keep their own status", async () => {
      const failed = await createSession(workspace);
      await api(`/sessions/${failed.id}/runs`, {
        workspace,
        method: "POST",
        body: { agentId: manager.id, message: scriptMessage([{ error: "boom" }]) },
        status: 202,
      });
      const failedEntry = await waitFor("the failed run", async () => {
        const entry = await listEntry(workspace, failed.id);
        return entry?.lastRun?.status === "failed" ? entry : null;
      });
      assert.ok(failedEntry.lastRun.error);

      const cancelled = await createSession(workspace);
      await api(`/sessions/${cancelled.id}/runs`, {
        workspace,
        method: "POST",
        body: { agentId: manager.id, message: scriptMessage([{ sleep: 60_000 }, { reply: "never" }]) },
        status: 202,
      });
      const running = await waitFor("the run to start", async () => {
        const entry = await listEntry(workspace, cancelled.id);
        return entry?.activeRun ? entry : null;
      });
      await api(`/runs/${running.activeRun.id}/cancel`, { workspace, method: "POST", status: 202 });
      const cancelledEntry = await waitFor("the cancelled run", async () => {
        const entry = await listEntry(workspace, cancelled.id);
        return entry?.lastRun?.status === "cancelled" ? entry : null;
      });
      assert.equal(cancelledEntry.activeRun, null);
    });

    await t.test("a manager waiting for subagents is not shown as completed", async () => {
      const session = await createSession(workspace);
      const { data: started } = await spawnBatch(workspace, session.id, manager.id, [
        {
          agent: worker.name,
          title: "Slow worker",
          prompt: scriptMessage([{ sleep: 5_000 }, { reply: "Slow work done." }]),
        },
      ]);

      // The manager's own turn completed, but the batch will wake it: the
      // sidebar must not show the completed check.
      const waiting = await waitForWaiting(workspace, session.id);
      assert.equal(waiting.lastRun.status, "completed");
      assert.equal(waiting.lastRun.id, started.run.id);
      assert.equal((await getSession(workspace, session.id)).waitingForSubagents, true);

      // The batch finishes: the manager is woken into a run (the spinner),
      // then that run's result replaces the waiting state.
      const woken = [];
      const finished = await waitFor("the manager to be woken and finish", async () => {
        const entry = await listEntry(workspace, session.id);
        if (entry?.activeRun) {
          assert.equal(entry.waitingForSubagents, false, "an active wake run isn't waiting");
          woken.push(entry.activeRun);
        }
        return entry &&
          !entry.activeRun &&
          entry.waitingForSubagents === false &&
          entry.lastRun?.trigger === "wake"
          ? entry
          : null;
      }, 120_000);
      assert.ok(
        woken.some((run) => run.trigger === "wake"),
        "the wake run was shown as the session's active run"
      );
      assert.equal(finished.lastRun.status, "completed");
      const detail = await getSession(workspace, session.id);
      assert.equal(detail.waitingForSubagents, false);
      assert.equal(detail.subagents[0].status, "completed");
    });

    await t.test("cancelled subagents don't leave the session waiting", async () => {
      const session = await createSession(workspace);
      await spawnBatch(workspace, session.id, manager.id, [
        {
          agent: worker.name,
          title: "Cancelled one",
          prompt: scriptMessage([{ sleep: 60_000 }, { reply: "never" }]),
        },
        {
          agent: worker.name,
          title: "Cancelled two",
          prompt: scriptMessage([{ sleep: 60_000 }, { reply: "never" }]),
        },
      ]);
      const spawned = await waitFor("both subagents to run", async () => {
        const detail = await getSession(workspace, session.id);
        return detail.subagents.length === 2 && detail.subagents.every((s) => s.status === "running")
          ? detail
          : null;
      });
      await waitForWaiting(workspace, session.id);
      for (const subagent of spawned.subagents) {
        await api(`/sessions/${session.id}/subagents/${subagent.id}/cancel`, {
          workspace,
          method: "POST",
          status: 202,
        });
      }

      // Cancelled counts as finished: the batch still wakes the manager, and
      // the wake run's result is what the sidebar keeps.
      const finished = await waitFor("the wake run after the cancels", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry &&
          !entry.activeRun &&
          entry.waitingForSubagents === false &&
          entry.lastRun?.trigger === "wake"
          ? entry
          : null;
      }, 120_000);
      assert.equal(finished.lastRun.status, "completed");
      const detail = await getSession(workspace, session.id);
      assert.deepEqual(detail.subagents.map((s) => s.status), ["cancelled", "cancelled"]);
      assert.equal(detail.waitingForSubagents, false);
    });

    await t.test("failed subagents don't leave the session waiting", async () => {
      const session = await createSession(workspace);
      await spawnBatch(workspace, session.id, manager.id, [
        {
          agent: worker.name,
          title: "Fails later",
          prompt: scriptMessage([{ sleep: 3_000 }, { error: "boom" }]),
        },
      ]);
      const waiting = await waitForWaiting(workspace, session.id);
      assert.equal(waiting.lastRun.status, "completed");

      const finished = await waitFor("the wake run after the failure", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry &&
          !entry.activeRun &&
          entry.waitingForSubagents === false &&
          entry.lastRun?.trigger === "wake"
          ? entry
          : null;
      }, 120_000);
      assert.equal(finished.lastRun.status, "completed");
      const detail = await getSession(workspace, session.id);
      assert.equal(detail.subagents[0].status, "failed");
      assert.equal(detail.waitingForSubagents, false);
    });

    await t.test("Stop all clears a waiting session without a wake run", async () => {
      const session = await createSession(workspace);
      await spawnBatch(workspace, session.id, manager.id, [
        {
          agent: worker.name,
          title: "Stopped one",
          prompt: scriptMessage([{ sleep: 60_000 }, { reply: "never" }]),
        },
        {
          agent: worker.name,
          title: "Stopped two",
          prompt: scriptMessage([{ sleep: 60_000 }, { reply: "never" }]),
        },
      ]);
      const waiting = await waitForWaiting(workspace, session.id);
      assert.equal(waiting.lastRun.status, "completed");

      await api(`/sessions/${session.id}/stop`, { workspace, method: "POST", status: 202 });
      const stopped = await waitFor("the session to stop waiting", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry && !entry.activeRun && entry.waitingForSubagents === false ? entry : null;
      });
      assert.equal(stopped.lastRun.status, "completed");
      // Stop all suppresses the batch: no wake run follows.
      const [{ n }] = await sql`select count(*) as n from runs
        where session_id = ${session.id} and trigger = 'wake'`;
      assert.equal(n, 0);
    });

    await t.test("cancelling the manager keeps it waiting for its subagents", async () => {
      const session = await createSession(workspace);
      const { data: started } = await spawnBatch(
        workspace,
        session.id,
        manager.id,
        [
          {
            agent: worker.name,
            title: "Still working",
            prompt: scriptMessage([{ sleep: 60_000 }, { reply: "never" }]),
          },
        ],
        [{ sleep: 60_000 }, { reply: "never" }]
      );
      await waitFor("the manager and its subagent to run", async () => {
        const detail = await getSession(workspace, session.id);
        return detail.activeRun && detail.subagents.length === 1 && detail.subagents[0].status === "running"
          ? detail
          : null;
      });

      await api(`/runs/${started.run.id}/cancel`, { workspace, method: "POST", status: 202 });
      const cancelled = await waitFor("the cancelled manager to wait for its subagent", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry &&
          !entry.activeRun &&
          entry.lastRun?.id === started.run.id &&
          entry.lastRun.status === "cancelled" &&
          entry.waitingForSubagents === true
          ? entry
          : null;
      });
      assert.equal(cancelled.waitingForSubagents, true);

      // Clean up: Stop all cancels the subagent and suppresses its report.
      await api(`/sessions/${session.id}/stop`, { workspace, method: "POST", status: 202 });
      await waitFor("the stopped session to stop waiting", async () => {
        const entry = await listEntry(workspace, session.id);
        return entry && !entry.activeRun && entry.waitingForSubagents === false ? entry : null;
      });
    });

    await t.test("archiving a waiting session clears its status", async () => {
      const session = await createSession(workspace);
      await spawnBatch(workspace, session.id, manager.id, [
        {
          agent: worker.name,
          title: "Archived mid-work",
          prompt: scriptMessage([{ sleep: 60_000 }, { reply: "never" }]),
        },
      ]);
      await waitForWaiting(workspace, session.id);

      await api(`/sessions/${session.id}/archive`, { workspace, method: "POST", status: 204 });
      const archived = (await api("/sessions/archived", { workspace })).data.sessions.find(
        (s) => s.id === session.id
      );
      assert.ok(archived, "the session is in Settings → Archived sessions");
      // Archived sessions clear the sidebar status, like `lastRun`.
      assert.equal(archived.waitingForSubagents, false);
      assert.equal((await getSession(workspace, session.id)).waitingForSubagents, false);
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
