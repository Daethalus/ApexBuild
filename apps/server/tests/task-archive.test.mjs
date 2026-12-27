import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Archiving hides a task from the board without deleting anything:
// `PATCH /api/workspaces/{slug}/tasks/:id` with `archived: true` leaves the
// task out of `GET .../tasks`, and `?archived=only` (or `include`) lists it.
// `POST .../tasks/archive` does the same for many tasks at once, which is what
// the board's per-column "Archive all" sends (the ids the column shows), and
// `archived: false` puts them back.
//
// Runs against the test server (the same setup as tests/session-archive.test.mjs);
// no worker is needed, since nothing here starts an agent:
//
//   npm run db:test -w app
//   npm run dev:test -w app
//   APEX_TEST_URL=http://localhost:3001 npm run test:task-archive -w app
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl } = await startTestServer();

test("tasks can be archived one at a time or a column at a time", { timeout: 120_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;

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
    authCookie = setCookie.split(";")[0];
  }

  async function createWorkspace(name) {
    const { data } = await api("/workspaces", { method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace.slug;
  }

  async function createTask(workspace, title, status = "backlog") {
    const { data } = await api("/tasks", {
      workspace,
      method: "POST",
      body: { title, status },
      status: 201,
    });
    return data.task;
  }

  const listTasks = async (workspace, query = "") =>
    (await api(`/tasks${query}`, { workspace })).data.tasks;

  const patchTask = async (workspace, id, body, status = 200) =>
    (await api(`/tasks/${id}`, { workspace, method: "PATCH", body, status })).data;

  await signUpForTests();

  try {
    const workspace = await createWorkspace(`Task archive test ${randomUUID()}`);

    await t.test("archiving hides a task and keeps the rest of it as it was", async () => {
      const task = await createTask(workspace, "Archive me");
      assert.equal(task.archivedAt, null);

      const archived = await patchTask(workspace, task.id, { archived: true });
      assert.ok(archived.task.archivedAt, "the task carries when it was archived");
      assert.equal(archived.task.status, task.status);
      // Archiving is organization, not an edit: the board's order doesn't move.
      assert.equal(archived.task.updatedAt, task.updatedAt);
      assert.deepEqual(archived.activity, [], "archiving adds no activity entry");

      assert.equal((await listTasks(workspace)).some((t) => t.id === task.id), false);
      assert.ok((await listTasks(workspace, "?archived=include")).some((t) => t.id === task.id));
      const only = await listTasks(workspace, "?archived=only");
      assert.deepEqual(only.map((t) => t.id), [task.id]);

      // Re-archiving keeps the first time, so restoring is stable.
      const again = await patchTask(workspace, task.id, { archived: true });
      assert.equal(again.task.archivedAt, archived.task.archivedAt);

      // The task page still reads it, and writing to it works.
      const detail = (await api(`/tasks/${task.id}`, { workspace })).data;
      assert.equal(detail.task.archivedAt, archived.task.archivedAt);
      await api(`/tasks/${task.id}/comments`, {
        workspace,
        method: "POST",
        body: { body: "Still here." },
        status: 201,
      });

      const restored = await patchTask(workspace, task.id, { archived: false });
      assert.equal(restored.task.archivedAt, null);
      assert.ok((await listTasks(workspace)).some((t) => t.id === task.id));
      assert.equal((await listTasks(workspace, "?archived=only")).some((t) => t.id === task.id), false);
    });

    await t.test("the board's query only accepts known archived values", async () => {
      await api("/tasks?archived=maybe", { workspace, status: 400 });
    });

    await t.test("a bad archive request is a 400", async () => {
      const task = await createTask(workspace, "Validation");
      await patchTask(workspace, task.id, { archived: "yes" }, 400);
      await api(`/tasks/${task.id}`, {
        workspace,
        method: "PATCH",
        body: {},
        status: 400,
      });
      await api(`/tasks/${task.id}`, {
        workspace,
        method: "PATCH",
        body: { archived: "yes" },
        status: 400,
      });
    });

    await t.test("'Archive all' takes the ids it is given and leaves the rest alone", async () => {
      const done1 = await createTask(workspace, "Done one", "done");
      const done2 = await createTask(workspace, "Done two", "done");
      const todo = await createTask(workspace, "Todo still open", "todo");

      const { data } = await api("/tasks/archive", {
        workspace,
        method: "POST",
        body: { ids: [done1.id, done2.id] },
      });
      assert.equal(data.count, 2);
      const active = await listTasks(workspace);
      assert.equal(active.some((t) => t.id === done1.id), false);
      assert.equal(active.some((t) => t.id === done2.id), false);
      assert.ok(active.some((t) => t.id === todo.id), "other columns are untouched");

      // The whole status instead of ids: the column's other option.
      const byStatus = await api("/tasks/archive", {
        workspace,
        method: "POST",
        body: { status: "todo" },
      });
      assert.equal(byStatus.data.count, 1);
      assert.equal((await listTasks(workspace)).some((t) => t.id === todo.id), false);

      // Nothing left to archive: a second run changes nothing and says so.
      const empty = await api("/tasks/archive", {
        workspace,
        method: "POST",
        body: { status: "todo" },
      });
      assert.equal(empty.data.count, 0);

      const restored = await api("/tasks/archive", {
        workspace,
        method: "POST",
        body: { ids: [done1.id, done2.id, todo.id], archived: false },
      });
      assert.equal(restored.data.count, 3);
      for (const id of [done1.id, done2.id, todo.id]) {
        assert.ok((await listTasks(workspace)).some((t) => t.id === id));
      }

      await api("/tasks/archive", { workspace, method: "POST", body: {}, status: 400 });
      await api("/tasks/archive", {
        workspace,
        method: "POST",
        body: { status: "not-a-status" },
        status: 400,
      });
    });

    await t.test("a bulk archive never touches another workspace's tasks", async () => {
      const other = await createWorkspace(`Task archive other ${randomUUID()}`);
      const theirs = await createTask(other, "Not yours");
      const mine = await createTask(workspace, "Mine");

      const { data } = await api("/tasks/archive", {
        workspace,
        method: "POST",
        body: { ids: [mine.id, theirs.id] },
      });
      assert.equal(data.count, 1);
      assert.ok((await listTasks(workspace)).some((t) => t.id === mine.id) === false);
      assert.ok(
        (await listTasks(other)).some((t) => t.id === theirs.id),
        "the task of the other workspace is still on its board"
      );
    });

    await t.test("deleting an archived task still deletes it for good", async () => {
      const task = await createTask(workspace, "Archived and deleted", "done");
      await patchTask(workspace, task.id, { archived: true });
      await api(`/tasks/${task.id}`, { workspace, method: "DELETE", status: 204 });
      await api(`/tasks/${task.id}`, { workspace, status: 404 });
      assert.equal((await listTasks(workspace, "?archived=only")).some((t) => t.id === task.id), false);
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
  }
});
