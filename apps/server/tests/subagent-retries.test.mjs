// Failed subagents (docs/manager-tools-and-subagents.md §7.9): a failure is
// escalated to the manager at once, without waiting for the rest of its
// batch, and the manager decides whether to run it again (`retry_subagent`)
// or to give up on it. The backend's own functions run against the test
// database; no worker is involved.
//
//   npm run db:test -w app
//   npm run test:subagent-retries -w app
//
// Needs `tsx` (the modules use the app's `@/` imports). Skipped when the test
// database can't be reached. Each test workspace is removed in finally.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

/** @type {typeof import("../src/server/subagents.ts")} */
let subagentsModule;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;

const workspaceIds = [];
const userIds = [];

before(async () => {
  subagentsModule = await import("../src/server/subagents.ts");
  dbModule = await import("../src/server/db/index.ts");
});

after(async () => {
  {
    for (const id of workspaceIds) {
      await sql`delete from workspaces where id = ${id}`.catch(async () => {
        // Rows without cascades first (sessions, agents, subagents).
        await sql`delete from subagents where workspace_id = ${id}`;
        await sql`delete from runs where session_id in (select id from sessions where workspace_id = ${id})`;
        await sql`delete from sessions where workspace_id = ${id} and kind = 'subagent'`;
        await sql`delete from sessions where workspace_id = ${id}`;
        await sql`delete from agents where workspace_id = ${id}`;
        await sql`delete from workspaces where id = ${id}`;
      });
    }
    for (const id of userIds) await sql`delete from users where id = ${id}`;
  }
});

/** A workspace with a manager chat session, a manager and two worker agents. */
async function setUp() {
  const [user] = await sql`
    insert into users (email, name) values (${`retry-${randomUUID()}@example.com`}, 'Retry test')
    returning id`;
  userIds.push(user.id);
  const [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Subagent retries', ${`retries-${randomUUID().slice(0, 8)}`})
    returning id, slug`;
  workspaceIds.push(workspace.id);

  const runtimes = JSON.stringify([{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }]);
  const [manager] = await sql`
    insert into agents (workspace_id, user_id, name, role, instructions, runtimes, is_default)
    values (${workspace.id}, ${user.id}, 'Manager', 'manager', 'Test.', ${runtimes}, true)
    returning id`;
  const [worker] = await sql`
    insert into agents (workspace_id, user_id, name, role, instructions, runtimes)
    values (${workspace.id}, ${user.id}, 'Worker', 'worker', 'Test.', ${runtimes})
    returning id`;
  const [other] = await sql`
    insert into agents (workspace_id, user_id, name, role, instructions, runtimes)
    values (${workspace.id}, ${user.id}, 'Backup worker', 'worker', 'Test.', ${runtimes})
    returning id`;

  const [session] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, agent_id)
    values (${workspace.id}, ${user.id}, 'Build the thing', 'chat', ${manager.id})
    returning id`;
  return {
    userId: user.id,
    workspaceId: workspace.id,
    workspaceSlug: workspace.slug,
    sessionId: session.id,
    managerId: manager.id,
    workerId: worker.id,
    otherWorkerId: other.id,
  };
}

/** A delegated subagent of the manager session, in `batchId`. */
async function addSubagent(
  env,
  { status, batchId = randomUUID(), error = null, attempts = 1, spawnedBy = "run-spawner", title = "Part" }
) {
  const [child] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, parent_session_id, agent_id)
    values (${env.workspaceId}, ${env.userId}, ${`Worker: ${title}`}, 'subagent', ${env.sessionId}, ${env.workerId})
    returning id`;
  const terminal = status !== "queued" && status !== "running";
  const [row] = await sql`
    insert into subagents (workspace_id, parent_session_id, session_id, batch_id, spawned_by_run_id,
      agent_id, agent_name, title, prompt, run_id, status, step, error, attempts, finished_at)
    values (${env.workspaceId}, ${env.sessionId}, ${child.id}, ${batchId}, ${spawnedBy},
      ${env.workerId}, 'Worker', ${title}, '[{"reply":"hi"}]', ${`run-${randomUUID()}`},
      ${status}, ${status}, ${error}, ${attempts}, ${terminal ? new Date() : null})
    returning *`;
  return row;
}

const subagentRow = async (id) => (await sql`select * from subagents where id = ${id}`)[0];

const wakes = (sessionId) =>
  sql`select id, status, assignment->>'prompt' as prompt from runs
    where session_id = ${sessionId} and trigger = 'wake' order by created_at`;

const reports = (sessionId) =>
  sql`select report, versions from messages
    where session_id = ${sessionId} and kind = 'subagent-report' order by position`;

/** The manager's run ends: the session is idle again. */
async function endManagerRun(env, runId) {
  await sql`update runs set status = 'completed', finished_at = now() where id = ${runId}`;
  await sql`update sessions set active_run = null where id = ${env.sessionId}`;
}

/** A running manager run on the session, as a tool call's context sees it. */
async function managerRun(env) {
  const id = `run-${randomUUID()}`;
  await sql`
    insert into runs (id, session_id, status, trigger, assignment, lease_expires_at)
    values (${id}, ${env.sessionId}, 'running', 'user', ${sql.json({ runId: id })}, now() + 60000)`;
  await sql`update sessions set active_run = ${sql.json({ id, status: "running" })} where id = ${env.sessionId}`;
  return id;
}

/** The context `retry_subagent` runs in, for the manager run `runId`. */
async function toolContext(env, runId) {
  const { runs } = await import("../src/server/db/schema.ts");
  const { eq } = await import("drizzle-orm");
  const [run] = await dbModule.db().select().from(runs).where(eq(runs.id, runId));
  const agent = { id: env.managerId, name: "Manager" };
  return {
    run,
    sessionId: env.sessionId,
    workspaceId: env.workspaceId,
    workspaceSlug: env.workspaceSlug,
    role: "manager",
    agent,
    actor: { kind: "agent", agent, runId, sessionId: env.sessionId },
    subagent: null,
  };
}

const retry = (ctx, input) =>
  dbModule.db().transaction((tx) => subagentsModule.retrySubagent(tx, ctx, input));

test("a failure wakes the manager before the rest of its batch", async () => {
  const env = await setUp();
  const batchId = randomUUID();
  const failed = await addSubagent(env, {
    status: "failed",
    batchId,
    error: "The worker stopped responding.",
    title: "Prototype",
  });
  const running = await addSubagent(env, { status: "running", batchId, title: "Research" });

  await subagentsModule.reconcileWakes();
  const [wake, ...more] = await wakes(env.sessionId);
  assert.ok(wake, "the manager is woken while the batch still runs");
  assert.equal(more.length, 0);
  assert.match(wake.prompt, /^\[ApexBuild\] A subagent you started stopped with an error\./);
  assert.match(wake.prompt, /1 other subagent is still running, and you are woken again when it finishes/);
  assert.match(wake.prompt, new RegExp(`retry_subagent with id "${failed.id}" runs it again`));
  assert.match(wake.prompt, /error="The worker stopped responding\."/);
  // Only the failure is reported; the running one stays pending for later.
  assert.ok(!wake.prompt.includes(running.id));
  assert.equal((await subagentRow(failed.id)).delivery, "delivered");
  assert.equal((await subagentRow(failed.id)).delivered_in_run_id, wake.id);
  assert.equal((await subagentRow(running.id)).delivery, "pending");

  const [report] = await reports(env.sessionId);
  assert.equal(report.report.stillRunning, 1);
  assert.deepEqual(
    report.report.subagents.map((s) => s.id),
    [failed.id]
  );

  // Giving up is not retrying: when the rest finishes, the batch reports
  // what is left, once.
  await endManagerRun(env, wake.id);
  await sql`update subagents set status = 'completed', result = 'Research done.', finished_at = now()
    where id = ${running.id}`;
  await subagentsModule.reconcileWakes();
  const all = await wakes(env.sessionId);
  assert.equal(all.length, 2);
  assert.match(all[1].prompt, /All subagents of 1 batch you started have finished/);
  assert.match(all[1].prompt, /Research done\./);
  assert.ok(!all[1].prompt.includes(failed.id), "the failure was already reported");
  const [, last] = await reports(env.sessionId);
  assert.equal(last.report.stillRunning, undefined);
});

test("a user's message delivers an early failure before it", async () => {
  const env = await setUp();
  const batchId = randomUUID();
  const failed = await addSubagent(env, { status: "failed", batchId, error: "Rate limited." });
  await addSubagent(env, { status: "running", batchId });

  const delivery = await dbModule.db().transaction(async (tx) => {
    const { lockSession } = await import("../src/server/sessions-store.ts");
    const session = await lockSession(tx, env.sessionId);
    return subagentsModule.prepareReportDelivery(tx, session);
  });
  assert.deepEqual(delivery.ids, [failed.id]);
  assert.equal(delivery.events[0].message.report.stillRunning, 1);
});

test("the manager retries a failed subagent on its own session", async () => {
  const env = await setUp();
  const batchId = randomUUID();
  const failed = await addSubagent(env, {
    status: "failed",
    batchId,
    error: "The worker stopped responding.",
    title: "Prototype",
  });
  const running = await addSubagent(env, { status: "running", batchId, title: "Research" });

  await subagentsModule.reconcileWakes();
  const [wake] = await wakes(env.sessionId);
  const ctx = await toolContext(env, wake.id);

  const result = JSON.parse(await retry(ctx, { id: failed.id, note: "Skip the benchmarks." }));
  assert.equal(result.id, failed.id);
  assert.equal(result.attempt, 2);
  assert.equal(result.maxAttempts, subagentsModule.MAX_SUBAGENT_ATTEMPTS);
  assert.match(result.next, /end your turn/);

  // The row is back in its batch, with a new run and its result pending.
  const row = await subagentRow(failed.id);
  assert.equal(row.status, "queued");
  assert.equal(row.attempts, 2);
  assert.equal(row.delivery, "pending");
  assert.equal(row.error, null);
  assert.equal(row.batch_id, batchId);
  assert.notEqual(row.run_id, failed.run_id);

  // The new run continues the subagent's own session.
  const [run] = await sql`select * from runs where id = ${row.run_id}`;
  assert.equal(run.session_id, failed.session_id);
  assert.equal(run.status, "queued");
  assert.equal(run.trigger, "subagent");
  assert.equal(run.parent_run_id, wake.id);
  assert.equal(run.assignment.role, "worker");
  assert.match(run.assignment.prompt, /stopped with an error: The worker stopped responding\./);
  assert.match(run.assignment.prompt, /Manager asked you to try again \(attempt 2 of 3\)/);
  assert.match(run.assignment.prompt, /<note from="Manager">\nSkip the benchmarks\.\n<\/note>/);
  assert.match(run.assignment.environment, /working for the manager agent "Manager"/);
  const [child] = await sql`select active_run from sessions where id = ${failed.session_id}`;
  assert.equal(child.active_run.id, row.run_id);
  const [message] = await sql`select role, versions from messages
    where session_id = ${failed.session_id} order by position desc limit 1`;
  assert.equal(message.role, "user");
  assert.equal(message.versions[0], run.assignment.prompt);

  // While it runs again, the batch isn't done: no wake.
  await endManagerRun(env, wake.id);
  await sql`update subagents set status = 'completed', result = 'Research done.', finished_at = now()
    where id = ${running.id}`;
  await subagentsModule.reconcileWakes();
  assert.equal((await wakes(env.sessionId)).length, 1);

  // The retry finishes: one report with the rest of the batch.
  await sql`update runs set status = 'completed', finished_at = now() where id = ${row.run_id}`;
  await sql`update sessions set active_run = null where id = ${failed.session_id}`;
  await dbModule.db().transaction((tx) =>
    subagentsModule.finishSubagentRun(
      tx,
      { id: row.run_id, sessionId: failed.session_id, trigger: "subagent" },
      "completed"
    )
  );
  await subagentsModule.reconcileWakes();
  const all = await wakes(env.sessionId);
  assert.equal(all.length, 2);
  assert.match(all[1].prompt, /All subagents of 1 batch you started have finished/);
  assert.ok(all[1].prompt.includes(failed.id));
  assert.match(all[1].prompt, /Research done\./);
  assert.equal((await subagentRow(failed.id)).delivery, "delivered");
});

test("a retry can hand the subagent to another worker agent", async () => {
  const env = await setUp();
  const failed = await addSubagent(env, { status: "failed", error: "Model not available." });
  const runId = await managerRun(env);
  const ctx = await toolContext(env, runId);

  const result = JSON.parse(await retry(ctx, { id: failed.id, agent: "backup worker" }));
  assert.equal(result.agent, "Backup worker");
  const row = await subagentRow(failed.id);
  assert.equal(row.agent_id, env.otherWorkerId);
  assert.equal(row.agent_name, "Backup worker");
  const [child] = await sql`select agent_id from sessions where id = ${failed.session_id}`;
  assert.equal(child.agent_id, env.otherWorkerId);
  const [run] = await sql`select assignment from runs where id = ${row.run_id}`;
  assert.equal(run.assignment.agent.id, env.otherWorkerId);
  // No note: no note tag.
  assert.ok(!run.assignment.prompt.includes("<note"));

  await assert.rejects(retry(ctx, { id: failed.id }), /is still running: only a subagent that stopped with an error/);
  await assert.rejects(
    retry(ctx, { id: (await addSubagent(env, { status: "failed" })).id, agent: "Nobody" }),
    /No worker agent "Nobody"/
  );
});

test("retries are refused when the subagent can't be run again", async () => {
  const env = await setUp();
  const runId = await managerRun(env);
  const ctx = await toolContext(env, runId);

  const completed = await addSubagent(env, { status: "completed" });
  await assert.rejects(retry(ctx, { id: completed.id }), (err) => {
    assert.equal(err.name, "SubagentError");
    assert.match(err.message, /finished: only a subagent that stopped with an error can be retried/);
    return true;
  });
  const cancelled = await addSubagent(env, { status: "cancelled" });
  await assert.rejects(retry(ctx, { id: cancelled.id }), /was cancelled/);

  const exhausted = await addSubagent(env, { status: "failed", error: "boom", attempts: 3 });
  await assert.rejects(retry(ctx, { id: exhausted.id }), /failed all 3 of its attempts/);
  // Nothing was written by a refused retry.
  const row = await subagentRow(exhausted.id);
  assert.equal(row.status, "failed");
  assert.equal(row.run_id, exhausted.run_id);

  const fixer = await addSubagent(env, { status: "failed", error: "boom", spawnedBy: null });
  await assert.rejects(retry(ctx, { id: fixer.id }), /resolve a merge conflict/);

  await assert.rejects(retry(ctx, { id: randomUUID() }), /No such subagent in this session/);
  await assert.rejects(retry(ctx, { id: "Prototype" }), /No such subagent in this session/);

  // A run that has ended can't retry anything.
  const failed = await addSubagent(env, { status: "failed", error: "boom" });
  await endManagerRun(env, runId);
  await assert.rejects(retry(ctx, { id: failed.id }), /This run has ended/);
  assert.equal((await subagentRow(failed.id)).status, "failed");
});
