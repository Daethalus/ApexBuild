// The workspace watchdog: severe run issues and failed
// runs become deduplicated escalations, and the session's owner (or the
// workspace's admins) gets one inbox item per new escalation. Runs the
// backend's own functions against the test database; no server is needed.
//
// `after()`. Assertions are scoped to this file's workspaces: the sweep itself
// looks at every workspace, which is the point of it.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
// The sweep's director handoff would create a director session and move a
// critical escalation to in_progress; these tests assert the escalation and
// inbox rows themselves. The handoff has its own tests.
process.env.APEX_WATCHDOG_DIRECTOR_HANDOFF = "0";

// Imported after the URL above, and safe without a database: `db()` connects
// on first use, never at import. The interval test below needs no rows.
const watchdog = await import("../src/server/watchdog.ts");
const store = await import("../src/server/escalations-store.ts");
// Also proves the database was created: the table has to exist.

/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;

/** @type {string[]} */
const workspaceIds = [];
/** @type {string[]} */
const userIds = [];

before(async () => {
  dbModule = await import("../src/server/db/index.ts");
  // Clear whatever earlier suites left behind, so each test's counts are its
  // own. The sweep is idempotent, so this is safe to repeat.
  await watchdog.sweepWatchdog();
});

const suffix = () => randomUUID().slice(0, 8);

async function user(name = "Watchdog user") {
  const [row] = await sql`
    insert into users (email, name)
    values (${`${name}-${suffix()}@example.test`}, ${name})
    returning id`;
  userIds.push(row.id);
  return row.id;
}

async function workspace(name) {
  const [row] = await sql`
    insert into workspaces (name, slug)
    values (${name}, ${`watchdog-${suffix()}`})
    returning id, name, slug`;
  workspaceIds.push(row.id);
  return row;
}

async function member(workspaceId, userId, role = "member") {
  await sql`
    insert into workspace_members (workspace_id, user_id, role)
    values (${workspaceId}, ${userId}, ${role})`;
}

async function session(workspaceId, title, userId = null) {
  const [row] = await sql`
    insert into sessions (workspace_id, title, user_id)
    values (${workspaceId}, ${title}, ${userId})
    returning id`;
  return row.id;
}

/** A failed run, by default finished five minutes ago. */
async function failedRun(sessionId, error = "The run ended with a failure.") {
  const id = `run-${randomUUID()}`;
  await sql`
    insert into runs (id, session_id, status, error, assignment, lease_expires_at, finished_at)
    values (
      ${id}, ${sessionId}, 'failed', ${error}, '{}',
      now() + (60 * 1000), now() - (5 * 60000)
    )`;
  return id;
}

async function issue({
  runId, sessionId, workspaceId, kind, message = `It was ${kind}.`, minutesAgo = 5, workerId = null,
}) {
  await sql`
    insert into run_issues (run_id, session_id, workspace_id, worker_id, source, kind, message, created_at)
    values (
      ${runId}, ${sessionId}, ${workspaceId}, ${workerId}, 'backend', ${kind}, ${message},
      now() - (${minutesAgo} * 60000)
    )`;
}

const escalationsOf = (workspaceId) =>
  sql`select * from escalations where workspace_id = ${workspaceId} order by created_at`;
const inboxOf = (workspaceId) =>
  sql`select * from inbox_items where workspace_id = ${workspaceId} order by created_at`;

test("one escalation per source key, with an inbox item for the session's owner", async (t) => {
  const owner = await user("Owner");
  const ws = await workspace("Watchdog owner");
  await member(ws.id, owner);
  const sessionId = await session(ws.id, "Fix the CI", owner);
  const runId = await failedRun(sessionId, "The runner stopped responding.");
  await issue({
    runId,
    sessionId,
    workspaceId: ws.id,
    kind: "lease_expired",
    message: "The runner stopped responding.",
  });

  const first = await watchdog.sweepWatchdog();
  assert.ok(first.escalated >= 1);

  const escalations = await escalationsOf(ws.id);
  assert.equal(escalations.length, 1);
  const [escalation] = escalations;
  assert.equal(escalation.source, "run_issue");
  assert.equal(escalation.source_key, `${runId}:lease_expired`);
  assert.equal(escalation.severity, "critical");
  assert.equal(escalation.status, "open");
  assert.equal(escalation.session_id, sessionId);
  assert.equal(escalation.workspace_id, ws.id);
  assert.match(escalation.title, /runner stopped responding/);
  assert.match(escalation.title, /Fix the CI/);
  assert.ok(
    escalation.body.includes(` /sessions/${sessionId}`),
    `body links the session: ${escalation.body}`
  );

  const items = await inboxOf(ws.id);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.user_id, owner);
  assert.equal(item.kind, "failure");
  assert.equal(item.sender, "Watchdog");
  assert.equal(item.title, `Something needs attention in ${ws.name}`);
  assert.equal(item.preview, "The runner stopped responding.");
  assert.equal(item.session_id, sessionId);
  assert.equal(item.unread, true);
  assert.ok(item.body.includes(` /sessions/${sessionId}`));
  assert.ok(item.body.includes(runId));

  // The same key again: no second escalation and no second notification.
  const second = await watchdog.sweepWatchdog();
  assert.equal(second.escalated, 0);
  assert.equal(second.reopened, 0);
  assert.equal(second.notified, 0);
  assert.equal((await escalationsOf(ws.id)).length, 1);
  assert.equal((await inboxOf(ws.id)).length, 1);
});

test("a warning-level issue escalates too, with warning severity", async (t) => {
  const owner = await user("Owner");
  const ws = await workspace("Watchdog warning");
  await member(ws.id, owner);
  const sessionId = await session(ws.id, "Retry loop", owner);
  const runId = await failedRun(sessionId);
  await issue({
    runId,
    sessionId,
    workspaceId: ws.id,
    kind: "requeued",
    message: "Attempt 1 goes back in the queue: the runner never fetched its assignment.",
  });

  await watchdog.sweepWatchdog();

  const [escalation] = await escalationsOf(ws.id);
  assert.equal(escalation.source_key, `${runId}:requeued`);
  assert.equal(escalation.severity, "warning");
  assert.match(escalation.title, /went back in the queue/);
});

test("no escalation and no inbox item when the workspace has nobody to tell", async (t) => {

  // A workspace without members at all.
  const empty = await workspace("Watchdog empty");
  const emptySession = await session(empty.id, "Nobody's run");
  const emptyRun = await failedRun(emptySession);
  await issue({
    runId: emptyRun,
    sessionId: emptySession,
    workspaceId: empty.id,
    kind: "sandbox_exited",
    message: "The runner was killed (SIGKILL).",
  });

  // A workspace with only plain members, and a run whose session has no owner:
  // there is no owner and no admin to notify.
  const plainMember = await user("Plain member");
  const quiet = await workspace("Watchdog quiet");
  await member(quiet.id, plainMember, "member");
  const quietSession = await session(quiet.id, "Unowned run", null);
  const quietRun = await failedRun(quietSession);
  await issue({
    runId: quietRun,
    sessionId: quietSession,
    workspaceId: quiet.id,
    kind: "oom_kill",
    message: "The kernel killed a process in the sandbox.",
  });

  const result = await watchdog.sweepWatchdog();

  assert.equal(result.escalated, 0);
  assert.equal((await escalationsOf(empty.id)).length, 0);
  assert.equal((await inboxOf(empty.id)).length, 0);
  assert.equal((await escalationsOf(quiet.id)).length, 0);
  assert.equal((await inboxOf(quiet.id)).length, 0);
});

test("a failed run with no run issue is escalated as <run>:failed, to the admins", async (t) => {
  const admin = await user("Admin");
  const ws = await workspace("Watchdog failed run");
  await member(ws.id, admin, "admin");
  // No owner on the session, so the workspace's admins hear about it.
  const sessionId = await session(ws.id, "Legacy failure", null);
  const runId = await failedRun(sessionId, "The agent crashed without saying why.");

  await watchdog.sweepWatchdog();

  const escalations = await escalationsOf(ws.id);
  assert.equal(escalations.length, 1);
  const [escalation] = escalations;
  assert.equal(escalation.source, "failed_run");
  assert.equal(escalation.source_key, `${runId}:failed`);
  assert.equal(escalation.severity, "critical");
  assert.equal(escalation.session_id, sessionId);

  const items = await inboxOf(ws.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].user_id, admin);
  assert.equal(items[0].sender, "Watchdog");
  assert.match(items[0].preview, /crashed without saying why/);
});

test("a resolved escalation stays resolved for 24 h, then reopens once", async (t) => {
  const owner = await user("Owner");
  const ws = await workspace("Watchdog resolve");
  await member(ws.id, owner);
  const sessionId = await session(ws.id, "Flaky sandbox", owner);
  const runId = await failedRun(sessionId, "The sandbox exited.");
  await issue({
    runId,
    sessionId,
    workspaceId: ws.id,
    kind: "sandbox_exited",
    message: "The sandbox exited with code 137.",
  });

  await watchdog.sweepWatchdog();
  const [escalation] = await escalationsOf(ws.id);
  assert.equal(escalation.status, "open");

  // The session's owner is a member, so they may resolve their own problem.
  const resolved = await store.resolveEscalation(owner, escalation.id, "resolved", "Restarted it.");
  assert.equal(resolved?.status, "resolved");
  assert.equal(resolved?.directorSessionId, null);

  const afterResolve = await watchdog.sweepWatchdog();
  assert.equal(afterResolve.escalated, 0);
  assert.equal(afterResolve.reopened, 0);
  const [stillResolved] = await escalationsOf(ws.id);
  assert.equal(stillResolved.status, "resolved");
  assert.equal(stillResolved.resolution, "Restarted it.");
  assert.equal((await inboxOf(ws.id)).length, 1);

  // Past the cooldown the same key reopens its own row: one escalation, one
  // more notification, never a duplicate row.
  await sql`
    update escalations set updated_at = now() - (25 * 3600000)
    where id = ${escalation.id}`;
  const afterCooldown = await watchdog.sweepWatchdog();
  assert.equal(afterCooldown.reopened, 1);
  assert.equal(afterCooldown.escalated, 0);
  assert.equal(afterCooldown.notified, 1);
  const escalations = await escalationsOf(ws.id);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].status, "open");
  assert.equal(escalations[0].resolution, "");
  assert.equal((await inboxOf(ws.id)).length, 2);
});

test("resolveEscalation refuses a member who is neither an admin nor the owner", async (t) => {
  const owner = await user("Owner");
  const stranger = await user("Stranger");
  const admin = await user("Admin");
  const ws = await workspace("Watchdog access");
  await member(ws.id, owner, "member");
  await member(ws.id, stranger, "member");
  await member(ws.id, admin, "admin");
  const sessionId = await session(ws.id, "Someone else's run", owner);
  const runId = await failedRun(sessionId);
  await issue({
    runId,
    sessionId,
    workspaceId: ws.id,
    kind: "fatal",
    message: "The runner crashed.",
  });
  await watchdog.sweepWatchdog();
  const [escalation] = await escalationsOf(ws.id);
  assert.equal(escalation.status, "open");

  // A member of the workspace, but not of this session: no.
  assert.equal(await store.resolveEscalation(stranger, escalation.id, "dismissed", "not mine"), null);
  const [untouched] = await escalationsOf(ws.id);
  assert.equal(untouched.status, "open");

  // An admin may close anyone's, and the escalation maps to the wire type.
  const dismissed = await store.resolveEscalation(admin, escalation.id, "dismissed", "Not a problem.");
  assert.equal(dismissed?.status, "dismissed");
  assert.equal(dismissed?.workspace.slug, ws.slug);
  assert.equal(dismissed?.source, "run_issue");
});

test("listEscalations, escalationsForOverview and the count only see the caller's workspaces", async (t) => {
  const mine = await user("Mine");
  const theirs = await user("Theirs");
  const mySpace = await workspace("Watchdog mine");
  const theirSpace = await workspace("Watchdog theirs");
  await member(mySpace.id, mine);
  await member(theirSpace.id, theirs);

  const myEscalation = await store.recordEscalation({
    workspaceId: mySpace.id,
    source: "watchdog",
    sourceKey: `${mySpace.id}:manual`,
    severity: "warning",
    title: "Something to look at",
    body: "Details.",
  });
  assert.ok(myEscalation);
  const theirEscalation = await store.recordEscalation({
    workspaceId: theirSpace.id,
    source: "watchdog",
    sourceKey: `${theirSpace.id}:manual`,
    severity: "critical",
    title: "Private problem",
  });
  assert.ok(theirEscalation);
  // The unique index dedupes: the same key again inserts nothing.
  assert.equal(
    await store.recordEscalation({
      workspaceId: mySpace.id,
      source: "watchdog",
      sourceKey: `${mySpace.id}:manual`,
      title: "Duplicate",
    }),
    null
  );

  const listed = await store.listEscalations(mine, { status: "all" });
  assert.deepEqual(
    listed.map((row) => row.id),
    [myEscalation.id]
  );
  assert.equal(listed[0].workspace.id, mySpace.id);
  assert.equal(listed[0].workspace.slug, mySpace.slug);
  assert.equal(typeof listed[0].createdAt, "string");

  const overview = await store.escalationsForOverview(mine);
  assert.deepEqual(
    overview.map((row) => row.id),
    [myEscalation.id]
  );
  assert.equal(await store.openEscalationCount(mine), 1);
  assert.equal(await store.openEscalationCount(theirs), 1);
  assert.deepEqual(
    (await store.escalationsForOverview(theirs)).map((row) => row.id),
    [theirEscalation.id]
  );

  // A filter for a workspace the caller can't open returns nothing.
  assert.deepEqual(await store.listEscalations(mine, { workspaceId: theirSpace.id }), []);
  assert.equal(await store.getEscalation(mine, theirEscalation.id), null);

  // The handoff: attaching a director session takes it out of the open queue.
  const attached = await store.attachDirectorSession(mine, myEscalation.id, randomUUID());
  assert.equal(attached?.status, "in_progress");
  assert.ok(attached?.directorSessionId);
  assert.equal(await store.openEscalationCount(mine), 1);
  assert.deepEqual(await store.listEscalations(mine, { status: "open" }), []);
});

test("two sweeps at once create one escalation and one notification", async (t) => {
  const owner = await user("Owner");
  const ws = await workspace("Watchdog concurrent");
  await member(ws.id, owner);
  const sessionId = await session(ws.id, "Two sweepers", owner);
  const runId = await failedRun(sessionId, "The runner crashed.");
  await issue({
    runId,
    sessionId,
    workspaceId: ws.id,
    kind: "fatal",
    message: "The runner crashed.",
  });

  const [first, second] = await Promise.all([
    watchdog.sweepWatchdog(),
    watchdog.sweepWatchdog(),
  ]);

  // The unique index lets exactly one of them insert, and only the winner
  // notifies: one escalation, one inbox item, never two.
  assert.equal(first.escalated + second.escalated, 1);
  assert.equal(first.notified + second.notified, 1);
  assert.equal((await escalationsOf(ws.id)).length, 1);
  assert.equal((await inboxOf(ws.id)).length, 1);
});

test("the interval defaults to a minute and the critical kinds are the severe ones", (t) => {
  if (process.env.APEX_WATCHDOG_INTERVAL_MS) return t.skip("the interval is set in the environment");
  assert.equal(watchdog.WATCHDOG_INTERVAL_MS, 60_000);
  assert.equal(watchdog.WATCHDOG_WINDOW_MS, 24 * 60 * 60_000);
  for (const kind of [
    "sandbox_exited",
    "sandbox_not_started",
    "lease_expired",
    "runner_stopped",
    "oom_kill",
    "fatal",
    "run_failed",
  ]) {
    assert.ok(watchdog.CRITICAL_ISSUE_KINDS.has(kind), `${kind} is critical`);
  }
  // A requeue is a hiccup on the way, not a lost run.
  assert.ok(!watchdog.CRITICAL_ISSUE_KINDS.has("requeued"));
  assert.ok(!watchdog.CRITICAL_ISSUE_KINDS.has("backend_unreachable"));
});

// One problem, one alert. On 2026-12-27 one worker with a
// bad connection lost 36 runs in three hours; every run left up to four issues,
// and each issue was an escalation, an inbox item and a director session.

/** A workspace with one member and a session of theirs. */
async function scene(name) {
  const owner = await user("Owner");
  const ws = await workspace(name);
  await member(ws.id, owner);
  const workerId = `worker-${suffix()}`;
  /** A run lost on the worker, leaving these issues. */
  const lose = async (kinds, { minutesAgo = 5, title = "Some work", userId = owner, worker = workerId } = {}) => {
    const sessionId = await session(ws.id, title, userId);
    const runId = await failedRun(sessionId);
    await sql`update runs set worker_id = ${worker} where id = ${runId}`;
    for (const kind of kinds) {
      await issue({ runId, sessionId, workspaceId: ws.id, kind, minutesAgo, workerId: worker });
    }
    return { runId, sessionId };
  };
  return { owner, ws, workerId, lose };
}

const LOST = ["backend_unreachable", "backend_lost", "sandbox_exited", "sandbox_destroyed"];

test("an outage the runner recovered from alerts nobody", async (t) => {
  const { owner, ws, workerId } = await scene("Watchdog recovered");
  const sessionId = await session(ws.id, "Still going", owner);
  const runId = `run-${randomUUID()}`;
  await issue({ runId, sessionId, workspaceId: ws.id, kind: "backend_unreachable", workerId });
  await watchdog.sweepWatchdog();
  assert.equal((await escalationsOf(ws.id)).length, 0);
  assert.equal((await inboxOf(ws.id)).length, 0);
});

test("a failed run whose only issue is a recovered outage is still escalated", async (t) => {
  const { ws, lose } = await scene("Watchdog safety net");
  const { runId } = await lose(["backend_unreachable"]);
  await watchdog.sweepWatchdog();
  assert.deepEqual((await escalationsOf(ws.id)).map((row) => row.source_key), [`${runId}:failed`]);
});

test("a run that leaves several issues is one escalation, also when they arrive apart", async (t) => {
  const { ws, workerId, lose } = await scene("Watchdog one run");
  // The runner says it lost the backend; the worker sees the exit a minute later.
  const { runId, sessionId } = await lose(["backend_lost"]);
  await watchdog.sweepWatchdog();
  let [escalation] = await escalationsOf(ws.id);
  assert.equal(escalation.severity, "warning");
  await issue({ runId, sessionId, workspaceId: ws.id, kind: "sandbox_exited", minutesAgo: 1, workerId });
  await issue({ runId, sessionId, workspaceId: ws.id, kind: "sandbox_destroyed", minutesAgo: 1, workerId });
  await watchdog.sweepWatchdog();
  const escalations = await escalationsOf(ws.id);
  assert.equal(escalations.length, 1);
  [escalation] = escalations;
  assert.equal(escalation.severity, "critical");
  assert.match(escalation.title, /The sandbox stopped/);
  assert.match(escalation.body, /Issue: sandbox_exited, backend_lost, sandbox_destroyed/);
  assert.equal((await inboxOf(ws.id)).length, 1);
});

test("an outage that keeps losing runs on one worker is one alert", async (t) => {
  const { ws, workerId, lose } = await scene("Watchdog outage");
  let joined = 0;
  for (let sweep = 0; sweep < 3; sweep++) {
    for (let run = 0; run < 4; run++) {
      await lose(LOST, { minutesAgo: 30 - sweep * 10 - run, title: `Work ${sweep}.${run}` });
    }
    joined += (await watchdog.sweepWatchdog()).joined;
  }
  assert.equal(joined, 11);
  const escalations = await escalationsOf(ws.id);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].title, `${workerId} lost 12 runs in ${ws.name}`);
  assert.equal(escalations[0].severity, "critical");
  // The newest runs are listed, the rest counted.
  assert.match(escalations[0].body, /"Work 2\.3"/);
  assert.doesNotMatch(escalations[0].body, /"Work 0\.0"/);
  assert.match(escalations[0].body, /and 4 more/);
  const items = await inboxOf(ws.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, `${workerId} lost 4 runs in ${ws.name}`);
});

test("another worker, cause or owner is another problem", async (t) => {
  const { ws, lose } = await scene("Watchdog apart");
  const colleague = await user("Colleague");
  await member(ws.id, colleague);
  await lose(["sandbox_exited"]);
  await lose(["sandbox_exited"], { worker: `worker-${suffix()}` });
  await lose(["oom_kill", "sandbox_exited"]);
  await lose(["sandbox_exited"], { userId: colleague, title: "Private work" });
  // The agent's own failures aren't the worker's: each stands alone.
  await lose(["runner_reported_failure"]);
  await lose(["runner_reported_failure"]);
  await watchdog.sweepWatchdog();
  const escalations = await escalationsOf(ws.id);
  assert.equal(escalations.length, 6);
  const mentions = escalations.filter((row) => row.body.includes("Private work"));
  assert.equal(mentions.length, 1);
  const theirs = (await inboxOf(ws.id)).filter((item) => item.user_id === colleague);
  assert.equal(theirs.length, 1);
});

test("a closed group stays quiet for an hour, then a new failure is a new alert", async (t) => {
  const { owner, ws, lose } = await scene("Watchdog closed group");
  await lose(LOST);
  await watchdog.sweepWatchdog();
  const [first] = await escalationsOf(ws.id);
  await store.resolveEscalation(owner, first.id, "resolved", "Retried it.");

  await lose(LOST, { minutesAgo: 1 });
  await watchdog.sweepWatchdog();
  assert.equal((await escalationsOf(ws.id)).length, 1);
  assert.equal((await inboxOf(ws.id)).length, 1);
  assert.equal((await escalationsOf(ws.id))[0].status, "resolved");

  await sql`update escalations set updated_at = now() - (61 * 60000) where id = ${first.id}`;
  await lose(LOST, { minutesAgo: 0 });
  await watchdog.sweepWatchdog();
  const escalations = await escalationsOf(ws.id);
  assert.deepEqual(escalations.map((row) => row.status), ["resolved", "open"]);
  assert.equal((await inboxOf(ws.id)).length, 2);
});

test("an open group nobody touched for hours doesn't swallow a new outage", async (t) => {
  const { ws, lose } = await scene("Watchdog stale group");
  await lose(LOST, { minutesAgo: 400 });
  await watchdog.sweepWatchdog();
  await sql`update escalations set updated_at = now() - (7 * 3600000) where workspace_id = ${ws.id}`;
  await lose(LOST);
  await watchdog.sweepWatchdog();
  assert.equal((await escalationsOf(ws.id)).length, 2);
  assert.equal((await inboxOf(ws.id)).length, 2);
});

test("runs escalated before escalation_runs existed aren't escalated again", async (t) => {
  const { ws, lose } = await scene("Watchdog upgrade");
  const { runId, sessionId } = await lose(LOST);
  // What the old watchdog wrote: one row per kind, no group, no covered runs.
  for (const kind of LOST) {
    await store.recordEscalation({
      workspaceId: ws.id, source: "run_issue", sourceKey: `${runId}:${kind}`, title: kind, sessionId,
      severity: kind === "sandbox_exited" ? "critical" : "warning",
    });
  }
  const sweep = async () => {
    await watchdog.sweepWatchdog();
    return [(await escalationsOf(ws.id)).length, (await inboxOf(ws.id)).length];
  };
  assert.deepEqual(await sweep(), [4, 0]);
  assert.deepEqual(await sweep(), [4, 0]);
});

test("a leftover warning of a run whose critical escalation was handled isn't raised", async (t) => {
  const { owner, ws, lose } = await scene("Watchdog leftovers");
  const { runId, sessionId } = await lose(LOST);
  // The old watchdog's rows, one per kind. A director closed the critical one.
  const rows = {};
  for (const kind of LOST) {
    rows[kind] = await store.recordEscalation({
      workspaceId: ws.id, source: "run_issue", sourceKey: `${runId}:${kind}`, title: kind, sessionId,
      severity: kind === "sandbox_exited" ? "critical" : "warning",
    });
  }
  await store.resolveEscalation(owner, rows.sandbox_exited.id, "resolved", "Handled.");
  const result = await watchdog.sweepWatchdog();
  assert.equal(result.raised ?? 0, 0);
  assert.deepEqual(
    (await escalationsOf(ws.id)).map((row) => `${row.title} ${row.severity} ${row.status}`).sort(),
    [
      "backend_lost warning open",
      "backend_unreachable warning open",
      "sandbox_destroyed warning open",
      "sandbox_exited critical resolved",
    ]
  );
});

test("sweeps at the same time put an outage in one escalation", async (t) => {
  const { ws, workerId, lose } = await scene("Watchdog overlapping");
  for (let run = 0; run < 5; run++) await lose(LOST, { minutesAgo: run + 1 });
  await Promise.all([1, 2, 3].map(() => watchdog.sweepWatchdog()));
  const escalations = await escalationsOf(ws.id);
  assert.deepEqual(escalations.map((row) => row.title), [`${workerId} lost 5 runs in ${ws.name}`]);
  assert.equal((await inboxOf(ws.id)).length, 1);
});


test("a director's failed run is not a problem of the workspace its session is anchored to", async () => {
  const { recordRunIssue } = await import("../src/server/run-issues.ts");
  const [ada, ben] = [await user("Anchor Ada"), await user("Anchor Ben")];
  const ws = await workspace("Watchdog anchor");
  await member(ws.id, ada, "admin");
  await member(ws.id, ben, "admin");
  const failed = async (kind, withIssue) => {
    const id = await session(ws.id, `Private ${kind}`, ada);
    await sql`update sessions set kind = ${kind} where id = ${id}`;
    const runId = await failedRun(id);
    if (withIssue) {
      // As `finishRun` calls it, with the session's workspace.
      await recordRunIssue(null, { runId, workspaceId: ws.id, source: "backend", kind: "run_failed", message: "Lost it" });
    }
    return runId;
  };
  const [issued] = [await failed("director", true), await failed("director", false)];
  const [stored] = await sql`select workspace_id from run_issues where run_id = ${issued}`;
  assert.equal(stored.workspace_id, null);
  await watchdog.sweepWatchdog();
  assert.equal((await escalationsOf(ws.id)).length, 0);
  assert.equal((await inboxOf(ws.id)).length, 0);
  assert.deepEqual(await store.listEscalations(ben), []);

  // A chat's still are.
  await failed("chat", true);
  await failed("chat", false);
  await watchdog.sweepWatchdog();
  assert.equal((await escalationsOf(ws.id)).length, 2);
});
