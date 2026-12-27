// What happens to the runs of the built-in worker when the server stops or
// comes back after a crash: the worker and its runners went with it.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { settleRuns } from "../src/server/runs.ts";

async function run({ status, attached = false, worker = "local", cancelled = false }) {
  const [workspace] = await sql`insert into workspaces (name, slug) values ('W', ${randomUUID()}) returning id`;
  const [session] = await sql`insert into sessions (workspace_id, title) values (${workspace.id}, 'S') returning id`;
  const id = `run-${randomUUID()}`;
  await sql`
    insert into runs (id, session_id, status, assignment, worker_id, attached, dispatch_attempts, token_hash,
      claimed_at, lease_expires_at, cancel_requested)
    values (${id}, ${session.id}, ${status}, ${sql.json({ agent: { id: randomUUID(), name: "A" }, history: [] })},
      ${worker}, ${attached}, ${worker ? 1 : 0}, ${worker && randomUUID()}, now(), now() + 60000, ${cancelled})`;
  return async () => (await sql`select * from runs where id = ${id}`)[0];
}

test("attached runs fail, claimed ones go back in the queue, waiting ones stay", async () => {
  await sql`insert into workers (id, instance_id, provider, slots) values ('local', 'i', 'local', 2), ('external', 'i', 'local', 2)`;
  const working = await run({ status: "running", attached: true });
  const claimed = await run({ status: "queued" });
  const cancelled = await run({ status: "queued", cancelled: true });
  const waiting = await run({ status: "queued", worker: null });
  const finished = await run({ status: "completed", attached: true });
  const external = await run({ status: "running", attached: true, worker: "external" });

  const result = await settleRuns("The server was stopped while this run was working.");
  assert.deepEqual(result, { failed: 1, requeued: 1 });

  const failed = await working();
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "The server was stopped while this run was working.");
  const issues = await sql`select kind from run_issues where run_id = ${failed.id}`;
  assert.deepEqual(issues.map((issue) => issue.kind), ["server_stopped"]);

  const requeued = await claimed();
  assert.equal(requeued.status, "queued");
  assert.equal(requeued.worker_id, null);
  assert.equal(requeued.dispatch_attempts, 0, "the stop doesn't cost an attempt");
  assert.equal((await cancelled()).status, "cancelled");
  assert.equal((await waiting()).status, "queued");
  assert.equal((await finished()).status, "completed");
  assert.equal((await external()).status, "running", "an external worker's run goes on");
  assert.deepEqual((await sql`select id from workers`).map((row) => row.id), ["external"]);

  // Again changes nothing.
  assert.deepEqual(await settleRuns("Again."), { failed: 0, requeued: 0 });
});
