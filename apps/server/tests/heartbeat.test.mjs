// Heartbeats carry the worker's drain state, protocol and build, and the
// backend answers with the operator's drain request
// (docs/zero-downtime-deploys.md §7, §8.3). The dispatch functions run
// against the test database, without a server.
//
//   npm run db:test -w app
//   npm run test:heartbeat -w app
//
// Needs `tsx` (the modules use the app's `@/` imports). Skipped when the test
// database can't be reached. Every row created here is removed in after().
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
// The draining-claim case below measures this short long-poll instead of
// waiting a real 25 s. Read at module load, so it must be set before the import.
process.env.APEX_CLAIM_WAIT_MS = "300";

/** @type {typeof import("../src/server/dispatch.ts")} */
let dispatch;
/** @type {typeof import("../src/server/db/index.ts")} */
let dbModule;
/** @type {typeof import("../src/server/lifecycle.ts")} */
let lifecycle;

const workerIds = [];

before(async () => {
  dispatch = await import("../src/server/dispatch.ts");
  dbModule = await import("../src/server/db/index.ts");
  lifecycle = await import("../src/server/lifecycle.ts");
});

const newWorkerId = () => {
  const id = `beat-test-${randomUUID()}`;
  workerIds.push(id);
  return id;
};

/** A heartbeat body as the worker sends it. */
const report = (workerId, instanceId, extra = {}) => ({
  workerId,
  instanceId,
  provider: "test",
  isolation: "container",
  sandbox: true,
  slots: 4,
  sandboxes: [],
  ...extra,
});

const row = async (id) =>
  (await sql`select * from workers where id = ${id}`)[0];

test("a heartbeat records protocol and build", async () => {
  const id = newWorkerId();
  const response = await dispatch.heartbeat(
    report(id, "instance-a", { protocol: 2, build: "abc1234", draining: true })
  );

  assert.deepEqual(response.destroy, []);

  const stored = await row(id);
  assert.equal(stored.protocol, 2);
  assert.equal(stored.build, "abc1234");
});

test("the HTTP parser keeps the drain, protocol and build fields", async () => {
  // The route hands `parseHeartbeat`'s result to `heartbeat()`. Dropping a
  // field there would make the store test above pass while the real endpoint
  // never recorded it.
  const parsed = dispatch.parseHeartbeat(
    report("beat-parser", "instance-a", { protocol: 2, build: "abc1234", draining: true })
  );
  assert.deepEqual(parsed, {
    workerId: "beat-parser",
    instanceId: "instance-a",
    provider: "test",
    isolation: "container",
    slots: 4,
    sandboxes: [],
    draining: true,
    protocol: 2,
    build: "abc1234",
  });

  // Absent fields stay absent, so a worker that predates them looks the same.
  const old = dispatch.parseHeartbeat(report("beat-parser", "instance-a"));
  assert.equal("draining" in old, false);
  assert.equal("protocol" in old, false);
  assert.equal("build" in old, false);

  // Malformed optional fields are a bad body, not a silently dropped value.
  assert.equal(dispatch.parseHeartbeat(report("beat-parser", "instance-a", { draining: "yes" })), null);
  assert.equal(dispatch.parseHeartbeat(report("beat-parser", "instance-a", { protocol: 0 })), null);
  assert.equal(dispatch.parseHeartbeat(report("beat-parser", "instance-a", { build: "" })), null);
});

test("a new instance takes the id over", async () => {
  const id = newWorkerId();
  await dispatch.heartbeat(report(id, "instance-a"));

  await dispatch.heartbeat(report(id, "instance-b"));

  const stored = await row(id);
  assert.equal(stored.instance_id, "instance-b");
});

test("an old instance is refused after a takeover", async () => {
  const id = newWorkerId();
  await dispatch.heartbeat(report(id, "instance-a"));
  await dispatch.heartbeat(report(id, "instance-b"));

  await assert.rejects(dispatch.heartbeat(report(id, "instance-a")), {
    name: "WorkerError",
    status: 409,
  });
});

test("a draining backend hands out no claims and writes nothing", async () => {
  const id = newWorkerId();
  // The drain is process-wide; this test file is its own process, and this is
  // the last case, so flipping the flag can't disturb the others.
  lifecycle.beginDrain();

  const claimed = await dispatch.claimRuns(
    {
      workerId: id,
      instanceId: "instance-a",
      slots: 4,
      provider: "test",
      isolation: "container",
      sandbox: true,
    },
    new AbortController().signal
  );

  assert.deepEqual(claimed, { runs: [] });
  assert.equal(await row(id), undefined, "the claim short-circuited before registering");
});