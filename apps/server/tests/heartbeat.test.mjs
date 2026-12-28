// Heartbeats carry the worker's drain state, protocol and build, and the
// backend answers with the operator's drain request. The dispatch functions run
// against the test database, without a server.
//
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
const beat = (workerId, instanceId) => dispatch.heartbeat({ workerId, tokenHash: null, instanceId }, {
  provider: "test",
  isolation: "container",
  slots: 4,
  sandboxes: [],
});

const row = async (id) =>
  (await sql`select * from workers where id = ${id}`)[0];

test("a new instance takes the id over", async () => {
  const id = newWorkerId();
  await beat(id, "instance-a");

  await beat(id, "instance-b");

  const stored = await row(id);
  assert.equal(stored.instance_id, "instance-b");
});

test("an old instance is refused after a takeover", async () => {
  const id = newWorkerId();
  await beat(id, "instance-a");
  await beat(id, "instance-b");

  await assert.rejects(beat(id, "instance-a"), {
    name: "WorkerError",
    status: 409,
  });
});

test("a draining backend refuses claims and writes nothing", async () => {
  const id = newWorkerId();
  // The drain is process-wide; this test file is its own process, and this is
  // the last case, so flipping the flag can't disturb the others.
  lifecycle.beginDrain();

  const claim = dispatch.claimRuns(
    { workerId: id, tokenHash: null, instanceId: "instance-a" },
    {
      slots: 4,
      provider: "test",
      isolation: "container",
    },
    new AbortController().signal
  );

  await assert.rejects(claim, { name: "WorkerError", status: 503 });
  assert.equal(await row(id), undefined, "the claim short-circuited before registering");
});