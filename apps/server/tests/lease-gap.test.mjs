// Leases survive a server that couldn't sweep for a while: a laptop that slept,
// a busy machine. `shiftLeasesForGap` records each sweep, and after a gap it
// moves every lease measured across it by the gap: runs (lease and the claim's
// acknowledgement window), model checks and the worker's last-seen time.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

/** @type {typeof import("../src/server/runs.ts")} */
let runsModule;

const workspaceIds = [];
const workerIds = [];

let setup;

before(async () => {
  runsModule = await import("../src/server/runs.ts");
  setup = await seed();
});

/**
 * The rows the shift touches: a workspace, sessions and runs (one attached and
 * running, one claimed but not attached, one finished), a worker and an active
 * model check.
 */
async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Lease gap test', ${`lease-gap-${suffix}`})
    returning id`;
  workspaceIds.push(workspace.id);
  const workspaceId = workspace.id;

  const session = async (title) => {
    const [row] = await sql`
      insert into sessions (workspace_id, title)
      values (${workspaceId}, ${title})
      returning id`;
    return row.id;
  };
  const runningSession = await session("Running");
  const queuedSession = await session("Claimed, not attached");

  const workerId = `lease-gap-${randomUUID()}`;
  workerIds.push(workerId);
  await sql`
    insert into workers (id, instance_id, provider, slots, last_seen_at)
    values (${workerId}, ${randomUUID()}, 'test', 4, now() - (20 * 1000))`;

  const run = async ({ sessionId, status, attached, claimedAt, leaseSeconds, attempt = 1 }) => {
    const id = `run-${randomUUID()}`;
    await sql`
      insert into runs (
        id, session_id, status, assignment, attached, worker_id, dispatch_attempts,
        claimed_at, lease_expires_at
      ) values (
        ${id}, ${sessionId}, ${status}, '{}', ${attached}, ${workerId},
        ${attempt}, now() - (${claimedAt} * 1000),
        now() - (${leaseSeconds} * 1000)
      )`;
    return id;
  };
  const runningRunId = await run({
    sessionId: runningSession,
    status: "running",
    attached: true,
    claimedAt: 20,
    leaseSeconds: 10,
  });
  const queuedRunId = await run({
    sessionId: queuedSession,
    status: "queued",
    attached: false,
    claimedAt: 20,
    leaseSeconds: 10,
  });
  const finishedRunId = await run({
    sessionId: runningSession,
    status: "completed",
    attached: true,
    claimedAt: 120,
    leaseSeconds: 90,
  });

  const discoveryId = `discovery-${randomUUID()}`;
  await sql`
    insert into model_discoveries (
      id, workspace_id, status, trigger, worker_id, attached, dispatch_attempts,
      claimed_at, lease_expires_at
    ) values (
      ${discoveryId}, ${workspaceId}, 'running', 'manual', ${workerId}, true, 1,
      now() - (20 * 1000), now() - (10 * 1000)
    )`;

  return {
    workspaceId,
    workerId,
    runningRunId,
    queuedRunId,
    finishedRunId,
    discoveryId,
  };
}

/** Every timestamp the shift may move, as seconds since the epoch. */
async function snapshot() {
  const [row] = await sql`
    select
      (select lease_expires_at / 1000.0 from runs where id = ${setup.runningRunId}) as running_lease,
      (select claimed_at / 1000.0 from runs where id = ${setup.runningRunId}) as running_claimed,
      (select lease_expires_at / 1000.0 from runs where id = ${setup.queuedRunId}) as queued_lease,
      (select claimed_at / 1000.0 from runs where id = ${setup.queuedRunId}) as queued_claimed,
      (select lease_expires_at / 1000.0 from runs where id = ${setup.finishedRunId}) as finished_lease,
      (select last_seen_at / 1000.0 from workers where id = ${setup.workerId}) as worker_seen,
      (select lease_expires_at / 1000.0 from model_discoveries where id = ${setup.discoveryId}) as discovery_lease,
      (select claimed_at / 1000.0 from model_discoveries where id = ${setup.discoveryId}) as discovery_claimed,
      (select (now() - swept_at) / 1000.0 from control_plane where id = 1) as swept_age
  `;
  return row;
}

/** Put the control-plane clock `seconds` in the past. */
async function setSweptAt(seconds) {
  await sql`
    insert into control_plane (id, swept_at)
    values (1, now() - (${seconds} * 1000))
    on conflict (id) do update set swept_at = now() - (${seconds} * 1000)`;
}

const ms = (seconds) => seconds * 1000;

/** Snapshot values are seconds since the epoch; the shift should be `seconds`. */
function assertMovedBy(before, after, seconds, label) {
  const delta = after - before;
  assert.ok(
    delta >= seconds - 1 && delta <= seconds + 3,
    `${label}: moved ${delta.toFixed(3)} s, expected about ${seconds} s`
  );
}

function assertNotMoved(before, after, label) {
  assert.equal(after, before, `${label}: must not move`);
}

test("a 60 s gap shifts every lease measured across it", async () => {
  const before = await snapshot();
  await setSweptAt(60);
  const [{ count }] =
    await sql`select count(*) as count from runs where status in ('queued', 'running')`;

  const result = await runsModule.shiftLeasesForGap();

  assert.ok(result, "a shift returns its gap");
  assert.ok(
    result.gapMs >= ms(60) && result.gapMs <= ms(62),
    `gap ${result.gapMs} ms was not about 60 s`
  );
  assert.equal(result.runs, count, "the count is the number of run leases shifted");
  const after = await snapshot();
  assertMovedBy(before.running_lease, after.running_lease, 60, "active run lease");
  assertMovedBy(before.queued_lease, after.queued_lease, 60, "queued run lease");
  assertMovedBy(before.queued_claimed, after.queued_claimed, 60, "unattached run claim");
  assertNotMoved(before.running_claimed, after.running_claimed, "attached run claim");
  assertNotMoved(before.finished_lease, after.finished_lease, "finished run lease");
  assertMovedBy(before.worker_seen, after.worker_seen, 60, "worker last seen");
  assertMovedBy(before.discovery_lease, after.discovery_lease, 60, "model check lease");
  assertMovedBy(before.discovery_claimed, after.discovery_claimed, 60, "model check claim");
  assert.ok(after.swept_age >= 0 && after.swept_age < 2, "the tick records itself");
});

test("a 2 s gap shifts nothing", async () => {
  const before = await snapshot();
  await setSweptAt(2);
  const result = await runsModule.shiftLeasesForGap();
  assert.ok(result);
  assert.ok(result.gapMs < 5_000, `gap ${result.gapMs} ms was not short`);
  assert.equal(result.runs, 0);
  const after = await snapshot();
  for (const key of Object.keys(before)) {
    if (key === "swept_age") continue;
    assertNotMoved(before[key], after[key], key);
  }
});

test("a night asleep shifts too", async () => {
  const before = await snapshot();
  await setSweptAt(8 * 3600);
  const result = await runsModule.shiftLeasesForGap();
  assert.ok(result);
  assert.ok(result.runs > 0);
  const after = await snapshot();
  assertMovedBy(before.running_lease, after.running_lease, 8 * 3600, "active run lease");
  assertMovedBy(before.worker_seen, after.worker_seen, 8 * 3600, "worker last seen");
  assertNotMoved(before.finished_lease, after.finished_lease, "finished run lease");
});

test("a first start records the row and shifts nothing", async () => {
  await sql`delete from control_plane`;
  const before = await snapshot();
  const result = await runsModule.shiftLeasesForGap();
  assert.equal(result, null, "there was no previous sweep to measure a gap from");
  const after = await snapshot();
  for (const key of Object.keys(before)) {
    if (key === "swept_age") continue;
    assertNotMoved(before[key], after[key], key);
  }
  const [row] = await sql`
    select id, (now() - swept_at) / 1000.0 as age from control_plane`;
  assert.equal(row.id, 1);
  assert.ok(row.age >= 0 && row.age < 2, "the row was inserted with now()");
});
