// Run issues (docs/run-issues.md): what goes wrong around a run is recorded
// with the context to tell why. Runs the backend's own functions against the
// test database; no server or worker is needed.
//
//   npm run db:test -w app
//   npm run test:run-issues -w app
//
// Skipped when the test database can't be reached. All rows are removed in
// `after()`.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

/** @type {typeof import("../src/server/runs.ts")} */
let runsModule;
/** @type {typeof import("../src/server/dispatch.ts")} */
let dispatchModule;
/** @type {typeof import("../src/server/run-issues.ts")} */
let issuesModule;
/** @type {typeof import("../src/server/platform-tools/sessions.ts")} */
let sessionToolsModule;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;

const workspaceIds = [];
const workerIds = [];
let workspaceId;
let workerId;
let instanceId;

before(async () => {
  runsModule = await import("../src/server/runs.ts");
  dispatchModule = await import("../src/server/dispatch.ts");
  issuesModule = await import("../src/server/run-issues.ts");
  sessionToolsModule = await import("../src/server/platform-tools/sessions.ts");
  dbModule = await import("../src/server/db/index.ts");

  const suffix = randomUUID().slice(0, 8);
  const [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Run issues test', ${`run-issues-${suffix}`})
    returning id`;
  workspaceId = workspace.id;
  workspaceIds.push(workspaceId);

  workerId = `run-issues-${randomUUID()}`;
  instanceId = randomUUID();
  workerIds.push(workerId);
  // A worker that is up: its last heartbeat was a second ago.
  await sql`
    insert into workers (id, instance_id, provider, slots, last_seen_at, build)
    values (${workerId}, ${instanceId}, 'test', 4, now() - (1 * 1000), 'abc123')`;
});

async function session(title) {
  const [row] = await sql`
    insert into sessions (workspace_id, title)
    values (${workspaceId}, ${title})
    returning id`;
  return row.id;
}

/**
 * A run in `status`, claimed by the test worker. `lease` is seconds from now
 * (negative: expired). Returns its id and its run token.
 */
async function run(sessionId, options = {}) {
  const {
    status = "running",
    attached = true,
    lease = 10,
    attempt = 1,
    contactAgo = 20,
    sandboxSeenAgo = 1,
    health = null,
  } = options;
  const id = `run-${randomUUID()}`;
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await sql`
    insert into runs (
      id, session_id, status, assignment, attached, worker_id, dispatch_attempts,
      claimed_at, lease_expires_at, token_hash, last_contact_at, sandbox_seen_at,
      runner_health, sandbox_id
    ) values (
      ${id}, ${sessionId}, ${status}, '{}', ${attached}, ${workerId},
      ${attempt}, now() - (60 * 1000), now() + (${lease} * 1000),
      ${tokenHash},
      ${attached ? sql`now() - (${contactAgo} * 1000)` : null},
      ${sandboxSeenAgo === null ? null : sql`now() - (${sandboxSeenAgo} * 1000)`},
      ${health === null ? null : sql.json(health)}, 'vm-1'
    )`;
  return { id, token };
}

async function issuesOf(runId) {
  return sql`select * from run_issues where run_id = ${runId} order by created_at`;
}

const identity = () => ({ workerId, instanceId });

test("a lease that runs out leaves a lease_expired issue with the run's last known state", async (t) => {
  const sessionId = await session("Silent runner");
  const health = {
    at: new Date(Date.now() - 18_000).toISOString(),
    memTotalMiB: 3939,
    memAvailableMiB: 80,
    rssMiB: 410,
    eventLoopMaxMs: 120,
  };
  const { id } = await run(sessionId, { lease: -2, contactAgo: 17, health });

  await runsModule.sweepExpiredLeases();

  const [row] = await sql`select status, error from runs where id = ${id}`;
  assert.equal(row.status, "failed");
  assert.equal(row.error, "The runner stopped responding.");
  const issues = await issuesOf(id);
  assert.equal(issues.length, 1);
  const [issue] = issues;
  assert.equal(issue.kind, "lease_expired");
  assert.equal(issue.source, "backend");
  assert.equal(issue.session_id, sessionId);
  assert.equal(issue.workspace_id, workspaceId);
  assert.equal(issue.attempt, 1);
  assert.equal(issue.worker_id, workerId);
  assert.equal(issue.message, "The runner stopped responding.");
  const details = issue.details;
  assert.ok(details.silentForS >= 16 && details.silentForS < 30, `silent ${details.silentForS}`);
  assert.equal(details.runnerHealth.memAvailableMiB, 80);
  assert.equal(details.worker.build, "abc123");
  assert.equal(details.sandboxId, "vm-1");
  assert.match(details.hint, /still had the sandbox/);
  assert.match(details.hint, /nearly out of memory/);
});

test("a claim whose runner never attached is requeued with a requeued issue", async (t) => {
  const sessionId = await session("Never attached");
  const { id } = await run(sessionId, { status: "queued", attached: false, lease: -2 });

  await runsModule.sweepExpiredLeases();

  const [row] = await sql`select status, worker_id from runs where id = ${id}`;
  assert.equal(row.status, "queued");
  assert.equal(row.worker_id, null);
  const [issue] = await issuesOf(id);
  assert.equal(issue.kind, "requeued");
  assert.match(issue.message, /^Attempt 1 goes back in the queue: .*never fetched the assignment/);
  assert.equal(issue.details.workerId, workerId);
});

test("a sandbox that exits fails the run with its exit code and console", async (t) => {
  const sessionId = await session("Sandbox exited");
  const { id } = await run(sessionId);
  const console = "[  812.1] Out of memory: Killed process 913 (node) total-vm:4123456kB\n";

  await dispatchModule.sandboxExited(identity(), id, {
    ...identity(),
    attempt: 1,
    stage: "run",
    reason: "The runner was killed (SIGKILL).",
    exitCode: 137,
    output: console,
    ranMs: 812_000,
  });

  const [row] = await sql`select status, error from runs where id = ${id}`;
  assert.equal(row.status, "failed");
  assert.equal(row.error, "The runner stopped unexpectedly: The runner was killed (SIGKILL).");
  const [issue] = await issuesOf(id);
  assert.equal(issue.kind, "sandbox_exited");
  assert.equal(issue.source, "worker");
  assert.equal(issue.details.exitCode, 137);
  assert.equal(issue.details.output, console);
  assert.equal(issue.details.ranMs, 812_000);
});

test("an exit reported after the run already ended is kept as its explanation", async (t) => {
  const sessionId = await session("Late exit");
  const { id } = await run(sessionId, { lease: -2 });
  await runsModule.sweepExpiredLeases();

  // The exit after a good run says nothing; a bad one is the explanation.
  await dispatchModule.sandboxExited(identity(), id, {
    ...identity(),
    attempt: 1,
    stage: "run",
    exitCode: 0,
  });
  await dispatchModule.sandboxExited(identity(), id, {
    ...identity(),
    attempt: 1,
    stage: "run",
    reason: "The Firecracker VM stopped before the runner reported an exit: Kernel panic",
    output: "Kernel panic - not syncing: Out of memory and no killable processes",
  });

  const kinds = (await issuesOf(id)).map((issue) => issue.kind);
  assert.deepEqual(kinds, ["lease_expired", "sandbox_exited"]);
  const [, late] = await issuesOf(id);
  assert.match(late.message, /^After the attempt had ended: /);
  assert.equal(late.details.runStatus, "failed");
});

test("a destroyed sandbox's console is kept, except after a run that ended well", async (t) => {
  const sessionId = await session("Destroyed");
  const failed = await run(sessionId, { lease: -2 });
  await runsModule.sweepExpiredLeases();
  const done = await run(await session("Done"), { status: "completed" });

  const report = (runId) =>
    dispatchModule.sandboxIssue(identity(), runId, {
      ...identity(),
      attempt: 1,
      kind: "sandbox_destroyed",
      message: "The worker destroyed the running sandbox: The backend no longer wants it.",
      details: { output: "runner: still thinking…" },
    });
  await report(failed.id);
  await report(done.id);

  const kinds = (await issuesOf(failed.id)).map((issue) => issue.kind);
  assert.deepEqual(kinds, ["lease_expired", "sandbox_destroyed"]);
  assert.equal((await issuesOf(done.id)).length, 0);

  // Another process holding the worker id is refused.
  await assert.rejects(
    dispatchModule.sandboxIssue({ workerId, instanceId: randomUUID() }, failed.id, {
      workerId,
      instanceId: randomUUID(),
      attempt: 1,
      kind: "sandbox_destroyed",
      message: "x",
    }),
    /in use by another instance/
  );
});

test("a runner reports issues with its token, also after the run closed", async (t) => {
  const sessionId = await session("Runner report");
  const { id, token } = await run(sessionId, { status: "failed" });
  const report = {
    kind: "run_closed",
    message: "The backend closed the run while the runner was still working.",
    details: { secondsSinceAccepted: 21 },
  };

  assert.equal((await runsModule.reportRunnerIssue(id, "wrong-token", report)).status, "not-found");
  assert.equal((await runsModule.reportRunnerIssue(id, token, report)).status, "ok");

  const [issue] = await issuesOf(id);
  assert.equal(issue.source, "runner");
  assert.equal(issue.kind, "run_closed");
  assert.equal(issue.details.secondsSinceAccepted, 21);
});

test("events keep the runner's health and last contact; a failure it reports is an issue", async (t) => {
  const sessionId = await session("Health");
  const { id, token } = await run(sessionId, { contactAgo: 30 });
  const health = { at: new Date().toISOString(), rssMiB: 200, memAvailableMiB: 1500 };

  const ok = await runsModule.ingestEvents(id, token, [{ type: "heartbeat", seq: 1 }], health);
  assert.equal(ok.status, "ok");
  const [row] = await sql`
    select runner_health, (now() - last_contact_at) / 1000.0 as contact_age
    from runs where id = ${id}`;
  assert.equal(row.runner_health.rssMiB, 200);
  assert.ok(row.contact_age < 5);

  await runsModule.ingestEvents(id, token, [
    { type: "run-finished", status: "failed", error: "Claude API: overloaded", seq: 2 },
  ]);
  const [issue] = await issuesOf(id);
  assert.equal(issue.kind, "runner_reported_failure");
  assert.equal(issue.source, "runner");
  assert.equal(issue.message, "Claude API: overloaded");
});

test("get_session shows the session's run issues on its first page", async (t) => {
  const sessionId = await session("Investigate me");
  const { id } = await run(sessionId, { lease: -2 });
  await runsModule.sweepExpiredLeases();

  const { db } = dbModule;
  const ctx = { workspaceId, sessionId: randomUUID() };
  const first = JSON.parse(
    await db().transaction((tx) =>
      sessionToolsModule.sessionTools.getSession(ctx, { session: sessionId }, tx)
    )
  );
  assert.equal(first.runIssues.length, 1);
  assert.equal(first.runIssues[0].runId, id);
  assert.equal(first.runIssues[0].kind, "lease_expired");
  assert.ok(Object.keys(first).indexOf("runIssues") < Object.keys(first).indexOf("messages"));

  const later = JSON.parse(
    await db().transaction((tx) =>
      sessionToolsModule.sessionTools.getSession(ctx, { session: sessionId, offset: 5 }, tx)
    )
  );
  assert.equal(later.runIssues, undefined);
});

test("parsing and bounds: junk health is dropped, details are capped", async (t) => {
  const { parseRunnerHealth, parseRunIssueReport, boundDetails } = issuesModule;
  assert.equal(parseRunnerHealth({ rssMiB: 3 }), null);
  assert.equal(parseRunnerHealth({ at: "yesterday" }), null);
  assert.deepEqual(
    parseRunnerHealth({ at: "2026-11-25T17:00:00.000Z", rssMiB: 12.3456, evil: "x", cpus: "2" }),
    { at: "2026-11-25T17:00:00.000Z", rssMiB: 12.35 }
  );

  assert.equal(parseRunIssueReport({ kind: "Bad Kind", message: "x" }), null);
  assert.equal(parseRunIssueReport({ kind: "ok_kind", message: "  " }), null);
  assert.equal(parseRunIssueReport({ kind: "ok_kind", message: "x", details: [] }), null);
  assert.deepEqual(parseRunIssueReport({ kind: "ok_kind", message: "x", other: 1 }), {
    kind: "ok_kind",
    message: "x",
  });

  const bounded = boundDetails({ output: "x".repeat(50_000), notes: "y".repeat(30_000), n: 1 });
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 16_384);
  assert.equal(bounded.n, 1);
  assert.ok(bounded.output.startsWith("…"));
  assert.deepEqual(boundDetails({ nul: "a\u0000b" }), { nul: "ab" });

  const exit = dispatchModule.parseSandboxExit({
    workerId: "w",
    instanceId: "i",
    attempt: 1,
    stage: "run",
    exitCode: 137,
    signal: "SIGKILL",
    output: "z".repeat(20_000),
    ranMs: -5,
  });
  assert.equal(exit.exitCode, 137);
  assert.equal(exit.signal, "SIGKILL");
  assert.equal(exit.output.length, 8_192);
  assert.equal(exit.ranMs, undefined);
  // A malformed diagnostic never refuses the exit itself.
  assert.ok(dispatchModule.parseSandboxExit({ workerId: "w", instanceId: "i", attempt: 1, stage: "run", signal: "kill -9; rm" }));
});

test("a heartbeat that lists a run's sandbox stamps when it was last seen", async (t) => {
  const sessionId = await session("Seen by the worker");
  const { id } = await run(sessionId, { sandboxSeenAgo: null });

  const response = await dispatchModule.heartbeat({
    workerId,
    instanceId,
    provider: "test",
    isolation: "container",
    sandbox: true,
    slots: 4,
    draining: false,
    protocol: 2,
    sandboxes: [{ runId: id, attempt: 1, sandboxId: "vm-1", state: "running" }],
  });

  assert.deepEqual(response.destroy, []);
  const [row] = await sql`
    select (now() - sandbox_seen_at) / 1000.0 as age from runs where id = ${id}`;
  assert.ok(row.age !== null && row.age < 5, `seen ${row.age} s ago`);
});
