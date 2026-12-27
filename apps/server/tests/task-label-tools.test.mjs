// Task labels in the agents' platform tools (docs/task-labels.md): list_tasks
// shows each task's labels and the workspace's set and filters by a label,
// update_task takes label names, an unknown name is a tool error naming the
// workspace's labels, and a subagent may label its own task only. Also the
// manager's brief, which names the task's labels.
//
// The handlers run against the test database directly (no server needed):
//
//   npm run db:test -w app
//   npm run test:task-label-tools -w app
//
// Needs `tsx` (the modules use the app's `@/` imports). Skipped when the test
// database can't be reached; every row created here is removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

// The registry first, as the app loads it: the task tools' module is part of
// an import cycle through the stores that only resolves in that order.
await import("../src/server/platform-tools/registry.ts");
const { taskTools } = await import("../src/server/platform-tools/tasks.ts");
const { toolSchemas } = await import("../src/server/platform-tools/schemas.ts");
const { taskAssignmentPrompt } = await import("../src/server/agent-environment.ts");
const { createTask, TaskError } = await import("../src/server/tasks-store.ts");

/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
let workspace;
const labels = {};

const ctx = (overrides = {}) => {
  const agent = { id: randomUUID(), name: "Planner" };
  return {
    run: {},
    sessionId: randomUUID(),
    userId: null,
    workspaceId: workspace.id,
    workspaceSlug: workspace.slug,
    role: "manager",
    agent,
    actor: { kind: "agent", agent, runId: "run-test", sessionId: randomUUID() },
    subagent: null,
    waitMs: null,
    ...overrides,
  };
};
const call = async (tool, context, input) =>
  JSON.parse(await taskTools[tool](context, toolSchemas[toSnake(tool)].parse(input), dbModule.db()));
const toSnake = (name) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** The message of the error `fn` rejects with. */
async function errorOf(fn) {
  try {
    await fn();
  } catch (err) {
    return err.message;
  }
  assert.fail("expected an error");
}

before(async () => {
  dbModule = await import("../src/server/db/index.ts");
  [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Label tools', ${`label-tools-${randomUUID().slice(0, 8)}`})
    returning id, slug`;
  for (const [name, color, description] of [
    ["bug", "red", "Something is broken"],
    ["frontend", "blue", ""],
  ]) {
    const [row] = await sql`
      insert into task_labels (workspace_id, name, color, description)
      values (${workspace.id}, ${name}, ${color}, ${description})
      returning id`;
    labels[name] = row.id;
  }
});

after(async () => {
  if (workspace) {
    await sql`delete from tasks where workspace_id = ${workspace.id}`;
    await sql`delete from workspaces where id = ${workspace.id}`;
  }
  if (dbModule) await dbModule.closeDb();
});

test("managers label tasks by name and agents see the labels", async () => {
  const manager = ctx();
  const createdTask = await createTask({ title: "Fix the login form" }, workspace.id, manager.actor);
  const created = await call("updateTask", manager, {
    task: createdTask.number,
    labels: ["Bug", "frontend"],
  });
  assert.deepEqual(created.task.labels, ["bug", "frontend"], "names match ignoring case");

  const other = await createTask({ title: "Unlabelled" }, workspace.id, manager.actor);
  assert.deepEqual(other.labelIds, []);

  const listed = await call("listTasks", manager, {});
  assert.deepEqual(listed.labels, [
    { name: "bug", description: "Something is broken" },
    { name: "frontend" },
  ]);
  const filtered = await call("listTasks", manager, { label: "bug" });
  assert.deepEqual(
    filtered.tasks.map((task) => task.title),
    ["Fix the login form"]
  );

  const updated = await call("updateTask", manager, {
    task: created.task.number,
    remove_labels: ["frontend"],
  });
  assert.deepEqual(updated.task.labels, ["bug"]);
  assert.deepEqual(updated.changes, ["labels − frontend"]);

  const replaced = await call("updateTask", manager, {
    task: created.task.number,
    labels: ["frontend"],
  });
  assert.deepEqual(replaced.changes, ["labels + frontend; labels − bug"]);

  const read = await call("getTask", manager, { task: created.task.number });
  assert.deepEqual(read.task.labels, ["frontend"]);
  assert.ok(read.activity.some((entry) => entry.kind === "labels"));

  const message = await errorOf(() =>
    call("updateTask", manager, { task: created.task.number, add_labels: ["urgent-ish"] })
  );
  assert.match(message, /No label "urgent-ish" in this workspace\. Labels in this workspace: bug, frontend\./);
  await assert.rejects(
    () => call("listTasks", manager, { label: "nope" }),
    (err) => err instanceof TaskError
  );
});

test("a subagent may label only the task it was assigned", async () => {
  const manager = ctx();
  const mine = await createTask({ title: "Subagent's task" }, workspace.id, manager.actor);
  const notMine = await createTask({ title: "Someone else's" }, workspace.id, manager.actor);
  const worker = ctx({ role: "worker", subagent: { taskId: mine.id } });

  const labelled = await call("updateTask", worker, { task: mine.number, add_labels: ["bug"] });
  assert.deepEqual(labelled.task.labels, ["bug"]);
  const message = await errorOf(() =>
    call("updateTask", worker, { task: notMine.number, add_labels: ["bug"] })
  );
  assert.match(message, /only work on the task they were assigned/);
});

test("the manager's brief names the task's labels", () => {
  const task = { number: 7, title: "Fix it", status: "todo", priority: "high", description: "Now" };
  const brief = taskAssignmentPrompt({ task, labels: ["bug", 'say "hi"'], by: "Ada", again: false });
  assert.match(brief, /<task number="7" title="Fix it" status="todo" priority="high" labels="bug, say 'hi'">/);
  const plain = taskAssignmentPrompt({ task, by: null, again: false });
  assert.match(plain, /<task number="7" title="Fix it" status="todo" priority="high">/);
});
