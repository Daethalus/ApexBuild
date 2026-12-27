import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Task labels (docs/task-labels.md): the workspace's set at
// `/api/workspaces/{slug}/tasks/labels`, a task's `labelIds` set on create
// and changed with `labelIds` / `addLabelIds` / `removeLabelIds`, the
// `labels` activity entries, deleting a label taking it off every task, and
// the `label_added` workflow trigger.
//
// Runs against the test server (the same setup as tests/task-archive.test.mjs);
// no worker is needed, since nothing here starts an agent:
//
//   npm run db:test -w app
//   npm run dev:test -w app
//   APEX_TEST_URL=http://localhost:3001 npm run test:task-labels -w app
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl } = await startTestServer();

test("tasks carry the workspace's labels", { timeout: 180_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;

  async function api(path, { workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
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
    const data = await api("/workspaces", { method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace.slug;
  }

  const createLabel = async (workspace, body, status = 201) =>
    (await api("/tasks/labels", { workspace, method: "POST", body, status }))?.label;
  const listLabels = async (workspace) => (await api("/tasks/labels", { workspace })).labels;
  const createTask = async (workspace, body, status = 201) =>
    (await api("/tasks", { workspace, method: "POST", body, status }))?.task;
  const patchTask = async (workspace, id, body, status = 200) =>
    api(`/tasks/${id}`, { workspace, method: "PATCH", body, status });
  const getTask = async (workspace, id) => api(`/tasks/${id}`, { workspace });

  await signUpForTests();

  try {
    const workspace = await createWorkspace(`Task labels test ${randomUUID()}`);
    const other = await createWorkspace(`Task labels other ${randomUUID()}`);

    await t.test("labels are created, listed by name, renamed and kept unique", async () => {
      assert.deepEqual(await listLabels(workspace), []);
      const bug = await createLabel(workspace, { name: "  bug ", color: "red", description: "Broken" });
      assert.equal(bug.name, "bug", "names are trimmed");
      assert.equal(bug.color, "red");
      assert.equal(bug.description, "Broken");
      const docs = await createLabel(workspace, { name: "Docs" });
      assert.equal(docs.color, "gray", "gray by default");
      await createLabel(workspace, { name: "alpha" });
      assert.deepEqual(
        (await listLabels(workspace)).map((label) => label.name),
        ["alpha", "bug", "Docs"],
        "listed by name, ignoring case"
      );

      // Names are unique ignoring case; other workspaces have their own set.
      const taken = await api("/tasks/labels", {
        workspace,
        method: "POST",
        body: { name: "BUG" },
        status: 409,
      });
      assert.match(taken.error, /already a label named "bug"/);
      await createLabel(other, { name: "bug" });

      await createLabel(workspace, { name: "" }, 400);
      await createLabel(workspace, { name: "x".repeat(41) }, 400);
      await createLabel(workspace, { name: "fine", color: "chartreuse" }, 400);

      const renamed = await api(`/tasks/labels/${docs.id}`, {
        workspace,
        method: "PATCH",
        body: { name: "docs", color: "blue" },
      });
      assert.equal(renamed.label.name, "docs", "changing only the case is allowed");
      assert.equal(renamed.label.color, "blue");
      await api(`/tasks/labels/${docs.id}`, {
        workspace,
        method: "PATCH",
        body: { name: "Bug" },
        status: 409,
      });
      // A label of another workspace isn't there.
      await api(`/tasks/labels/${docs.id}`, {
        workspace: other,
        method: "PATCH",
        body: { name: "mine" },
        status: 404,
      });
    });

    await t.test("a task takes labels on create and changes them one at a time", async () => {
      const labels = await listLabels(workspace);
      const byName = Object.fromEntries(labels.map((label) => [label.name, label]));
      const task = await createTask(workspace, {
        title: "Labelled",
        labelIds: [byName.bug.id, byName.docs.id, byName.bug.id],
      });
      assert.deepEqual(task.labelIds, [byName.bug.id, byName.docs.id], "repeats are dropped");

      const before = task.updatedAt;
      const added = await patchTask(workspace, task.id, { addLabelIds: [byName.alpha.id] });
      assert.deepEqual(added.task.labelIds, [byName.bug.id, byName.docs.id, byName.alpha.id]);
      assert.notEqual(added.task.updatedAt, before, "a label change is a change to the task");
      assert.equal(added.activity.length, 1);
      assert.equal(added.activity[0].kind, "labels");
      assert.deepEqual(added.activity[0].added, [{ id: byName.alpha.id, name: "alpha", color: "gray" }]);
      assert.deepEqual(added.activity[0].removed, []);

      // Adding a label the task has, or removing one it hasn't, changes nothing.
      const same = await patchTask(workspace, task.id, {
        addLabelIds: [byName.bug.id],
        removeLabelIds: [randomUUID()],
      });
      assert.deepEqual(same.activity, []);

      const removed = await patchTask(workspace, task.id, { removeLabelIds: [byName.bug.id] });
      assert.deepEqual(removed.task.labelIds, [byName.docs.id, byName.alpha.id]);
      assert.deepEqual(removed.activity[0].removed.map((label) => label.name), ["bug"]);

      // Replacing the set records both sides in one entry.
      const replaced = await patchTask(workspace, task.id, { labelIds: [byName.bug.id, byName.alpha.id] });
      assert.deepEqual(replaced.task.labelIds, [byName.alpha.id, byName.bug.id], "kept labels keep their place");
      assert.deepEqual(replaced.activity[0].added.map((label) => label.name), ["bug"]);
      assert.deepEqual(replaced.activity[0].removed.map((label) => label.name), ["docs"]);

      const cleared = await patchTask(workspace, task.id, { labelIds: [] });
      assert.deepEqual(cleared.task.labelIds, []);

      const detail = await getTask(workspace, task.id);
      assert.deepEqual(
        detail.activity.filter((entry) => entry.kind === "labels").length,
        4,
        "each change is one activity entry"
      );
    });

    await t.test("labels of another workspace, unknown ids and too many labels are refused", async () => {
      const [foreign] = await listLabels(other);
      await createTask(workspace, { title: "Nope", labelIds: [foreign.id] }, 400);
      await createTask(workspace, { title: "Nope", labelIds: ["bug"] }, 400);
      await createTask(workspace, { title: "Nope", labelIds: "bug" }, 400);
      const task = await createTask(workspace, { title: "Guarded" });
      await patchTask(workspace, task.id, { addLabelIds: [foreign.id] }, 400);
      assert.deepEqual((await getTask(workspace, task.id)).task.labelIds, []);

      const many = [];
      for (let i = 0; i < 21; i++) many.push((await createLabel(workspace, { name: `many-${i}` })).id);
      await patchTask(workspace, task.id, { labelIds: many }, 400);
      const twenty = await patchTask(workspace, task.id, { labelIds: many.slice(0, 20) });
      assert.equal(twenty.task.labelIds.length, 20);
      await patchTask(workspace, task.id, { addLabelIds: [many[20]] }, 400);
      for (const id of many) {
        await api(`/tasks/labels/${id}`, { workspace, method: "DELETE" });
      }
      assert.deepEqual((await getTask(workspace, task.id)).task.labelIds, []);
    });

    await t.test("deleting a label takes it off every task, archived ones too", async () => {
      const temp = await createLabel(workspace, { name: "temporary", color: "pink" });
      const [bug] = (await listLabels(workspace)).filter((label) => label.name === "bug");
      const shown = await createTask(workspace, { title: "Shown", labelIds: [temp.id, bug.id] });
      const hidden = await createTask(workspace, { title: "Hidden", labelIds: [temp.id] });
      await patchTask(workspace, hidden.id, { archived: true });
      const before = (await getTask(workspace, shown.id)).task;

      const deleted = await api(`/tasks/labels/${temp.id}`, { workspace, method: "DELETE" });
      assert.equal(deleted.tasks, 2);
      await api(`/tasks/labels/${temp.id}`, { workspace, method: "DELETE", status: 404 });

      const after = (await getTask(workspace, shown.id)).task;
      assert.deepEqual(after.labelIds, [bug.id]);
      assert.equal(after.updatedAt, before.updatedAt, "the task itself didn't change");
      assert.deepEqual((await getTask(workspace, hidden.id)).task.labelIds, []);
      assert.ok(!(await listLabels(workspace)).some((label) => label.id === temp.id));

      // Its past activity still names it as it was.
      const history = (await getTask(workspace, shown.id)).activity;
      assert.equal(history.filter((entry) => entry.kind === "labels").length, 0, "created with labels, no entry");
    });

    await t.test("a workflow watching for a label runs when a task gets it", async () => {
      const [bug] = (await listLabels(workspace)).filter((label) => label.name === "bug");
      const [docs] = (await listLabels(workspace)).filter((label) => label.name === "docs");
      const created = await api("/workflows", {
        workspace,
        method: "POST",
        body: {
          name: `Bug triage ${randomUUID()}`,
          graph: {
            nodes: [
              {
                id: "trigger",
                name: "Task trigger",
                config: { kind: "task_event", on: "label_added", labelId: bug.id },
              },
            ],
            edges: [],
          },
        },
        status: 201,
      });
      const workflowId = created.workflow.id;
      const runs = async () => (await api(`/workflows/${workflowId}/runs`, { workspace })).runs;

      const task = await createTask(workspace, { title: "Triage me" });
      await patchTask(workspace, task.id, { addLabelIds: [docs.id] });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.deepEqual(await runs(), [], "another label doesn't fire it");

      await patchTask(workspace, task.id, { addLabelIds: [bug.id] });
      // A task created with the label fires it too.
      await createTask(workspace, { title: "Born a bug", labelIds: [bug.id] });
      let found = [];
      for (let i = 0; i < 60 && found.length < 2; i++) {
        found = await runs();
        if (found.length < 2) await new Promise((resolve) => setTimeout(resolve, 500));
      }
      assert.equal(found.length, 2);
      assert.ok(found.every((run) => run.trigger === "task_event"));
      // The trigger node's output is the payload prompts read.
      const [first] = await sql`
        select n.output from workflow_run_nodes n
        join workflow_runs r on r.id = n.workflow_run_id
        where r.workflow_id = ${workflowId} and n.node_id = 'trigger'
        order by r.created_at limit 1`;
      const trigger = JSON.parse(first.output);
      assert.deepEqual(trigger.task.event, {
        on: "label_added",
        label: { id: bug.id, name: "bug", color: "red" },
      });
      assert.deepEqual(trigger.task.task.labels, ["docs", "bug"]);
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
