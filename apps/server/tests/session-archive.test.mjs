import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Archiving replaced deleting as the sidebar's default session action:
// `POST /api/workspaces/{slug}/sessions/:id/archive` hides the session from
// `GET .../sessions` and lists it under `GET .../sessions/archived` (Settings
// → Archived sessions), where `DELETE .../:id/archive` restores it and
// `DELETE .../:id` deletes it for good. `POST .../sessions/bulk` does the same
// for the all-sessions screen's selection (`{ action, ids }`). Runs can't stay
// alive in an archived session, and writing in one brings it back to the
// sidebar.
//
// Runs against the test server with the scripted runtime enabled (the same
// setup as tests/session-status.test.mjs):
//
//   npm run db:test -w app
//   npm run dev:test -w app
//   APEX_BACKEND_URL=http://localhost:3001 APEX_WORKER_ID=test-worker \
//   APEX_ENABLE_SCRIPTED_RUNTIME=1 npm run dev -w worker
//   APEX_TEST_URL=http://localhost:3001 npm run test:session-archive -w app
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });

test("archived sessions leave the sidebar and live in settings until restored or deleted", { timeout: 240_000 }, async (t) => {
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

  async function createManager(workspace) {
    const { data } = await api("/runtimes");
    const runtime = data.runtimes.find((item) => item.id === "scripted");
    assert.ok(runtime, "The scripted runtime must be enabled for these tests");
    const { data: created } = await api("/agents", {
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

  async function createSession(workspace) {
    const { data } = await api("/sessions", {
      workspace,
      method: "POST",
      body: { title: `Archive test ${randomUUID()}` },
      status: 201,
    });
    return data.session;
  }

  async function listSessions(workspace) {
    return (await api("/sessions", { workspace })).data.sessions;
  }

  async function listArchived(workspace) {
    return (await api("/sessions/archived", { workspace })).data.sessions;
  }

  async function getSession(workspace, id) {
    return (await api(`/sessions/${id}`, { workspace })).data.session;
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

  const scriptMessage = (...steps) => JSON.stringify(steps);

  ({ cookie: authCookie, userId } = await signUpForTests());

  try {
    const workspace = await createWorkspace(`Archive test ${randomUUID()}`);
    const manager = await createManager(workspace);

    await t.test("archiving moves a session from the sidebar to the archived list", async () => {
      const session = await createSession(workspace);
      assert.equal(session.archivedAt ?? null, null);
      assert.ok((await listSessions(workspace)).some((s) => s.id === session.id));
      assert.equal((await listArchived(workspace)).some((s) => s.id === session.id), false);

      // Already archived: a second archive is a no-op, not an error.
      await api(`/sessions/${session.id}/archive`, { workspace, method: "POST", status: 204 });
      await api(`/sessions/${session.id}/archive`, { workspace, method: "POST", status: 204 });

      assert.equal((await listSessions(workspace)).some((s) => s.id === session.id), false);
      const archived = (await listArchived(workspace)).filter((s) => s.id === session.id);
      assert.equal(archived.length, 1);
      assert.ok(archived[0].archivedAt, "the archived list carries when the session was archived");

      // The conversation is still there; only the sidebar hides it.
      const detail = await getSession(workspace, session.id);
      assert.equal(detail.id, session.id);
      assert.equal(detail.archivedAt, archived[0].archivedAt);
      assert.equal(detail.messages.length, 0);

      // Restoring puts it back on the sidebar and out of settings.
      await api(`/sessions/${session.id}/archive`, { workspace, method: "DELETE", status: 204 });
      assert.ok((await listSessions(workspace)).some((s) => s.id === session.id));
      assert.equal((await listArchived(workspace)).some((s) => s.id === session.id), false);
      assert.equal((await getSession(workspace, session.id)).archivedAt, null);

      // Permanent deletion is the second option: only it removes the session.
      await api(`/sessions/${session.id}/archive`, { workspace, method: "POST", status: 204 });
      await api(`/sessions/${session.id}`, { workspace, method: "DELETE", status: 204 });
      assert.equal((await listArchived(workspace)).some((s) => s.id === session.id), false);
      await api(`/sessions/${session.id}`, { workspace, status: 404 });
      await api(`/sessions/${session.id}/archive`, { workspace, method: "POST", status: 404 });
      await api(`/sessions/${session.id}/archive`, { workspace, method: "DELETE", status: 404 });
    });

    await t.test("archiving stops the session's active run", async () => {
      const session = await createSession(workspace);
      await api(`/sessions/${session.id}/runs`, {
        workspace,
        method: "POST",
        body: {
          agentId: manager.id,
          message: scriptMessage({ sleep: 60_000 }, { reply: "never" }),
        },
        status: 202,
      });
      await waitFor("the run to start", async () => (await getSession(workspace, session.id)).activeRun);

      await api(`/sessions/${session.id}/archive`, { workspace, method: "POST", status: 204 });
      const detail = await waitFor("the run to be cancelled", async () => {
        const current = await getSession(workspace, session.id);
        return current.activeRun ? null : current;
      });
      // Archived sessions aren't on the sidebar, so the cancelled run doesn't
      // leave a status icon behind for when it is restored.
      assert.equal(detail.lastRun, null);
    });

    await t.test("writing in an archived session restores it", async () => {
      const session = await createSession(workspace);
      await api(`/sessions/${session.id}/archive`, { workspace, method: "POST", status: 204 });

      const { data } = await api(`/sessions/${session.id}/runs`, {
        workspace,
        method: "POST",
        body: { agentId: manager.id, message: scriptMessage({ reply: "Back again." }) },
        status: 202,
      });
      assert.equal((await getSession(workspace, session.id)).archivedAt, null);
      assert.ok((await listSessions(workspace)).some((s) => s.id === session.id));
      assert.equal((await listArchived(workspace)).some((s) => s.id === session.id), false);

      // End the run so it doesn't outlive the test.
      await api(`/runs/${data.run.id}/cancel`, { workspace, method: "POST", status: 202 });
    });

    await t.test("bulk archiving and deleting change only the sessions they name", async () => {
      const first = await createSession(workspace);
      const second = await createSession(workspace);
      const third = await createSession(workspace);

      // The all-sessions screen archives a selection with one request.
      const { data: archived } = await api("/sessions/bulk", {
        workspace,
        method: "POST",
        body: { action: "archive", ids: [first.id, second.id] },
      });
      assert.equal(archived.count, 2);
      const sidebar = await listSessions(workspace);
      assert.equal(sidebar.some((s) => s.id === first.id || s.id === second.id), false);
      assert.ok(sidebar.some((s) => s.id === third.id), "sessions outside the selection stay");
      const archivedIds = (await listArchived(workspace)).map((s) => s.id);
      assert.ok(archivedIds.includes(first.id));
      assert.ok(archivedIds.includes(second.id));

      // Deleting a selection removes those sessions for good; ids that don't
      // exist change nothing and don't fail the call.
      const missing = randomUUID();
      const { data: deleted } = await api("/sessions/bulk", {
        workspace,
        method: "POST",
        body: { action: "delete", ids: [first.id, second.id, missing] },
      });
      assert.equal(deleted.count, 2);
      const remaining = (await listArchived(workspace)).map((s) => s.id);
      assert.equal(remaining.includes(first.id), false);
      assert.equal(remaining.includes(second.id), false);
      await api(`/sessions/${first.id}`, { workspace, status: 404 });
      await api(`/sessions/${second.id}`, { workspace, status: 404 });

      // An empty selection is a no-op, and the body is validated.
      const { data: none } = await api("/sessions/bulk", {
        workspace,
        method: "POST",
        body: { action: "archive", ids: [] },
      });
      assert.equal(none.count, 0);
      await api("/sessions/bulk", {
        workspace,
        method: "POST",
        body: { action: "forget", ids: [third.id] },
        status: 400,
      });
      await api("/sessions/bulk", {
        workspace,
        method: "POST",
        body: { action: "archive", ids: "not-an-array" },
        status: 400,
      });
    });

    await t.test("unknown sessions are 404s", async () => {
      const missing = randomUUID();
      await api(`/sessions/${missing}/archive`, { workspace, method: "POST", status: 404 });
      await api(`/sessions/${missing}/archive`, { workspace, method: "DELETE", status: 404 });
      await api("/sessions/not-a-uuid/archive", { workspace, method: "POST", status: 404 });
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
