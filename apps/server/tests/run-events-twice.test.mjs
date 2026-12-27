// One batch of events sent twice at once, as a retried request does: the run's
// counter lets only the first copy in.
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { before, test } from "node:test";

let runsModule;
const workspaceIds = [];

before(async () => {
  runsModule = await import("../src/server/runs.ts");
});


/** A session with one attached, active run and its token. */
async function seed({ leaseSeconds = 60 } = {}) {
  const [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Run locks', ${`run-locks-${randomUUID().slice(0, 8)}`}) returning id`;
  workspaceIds.push(workspace.id);
  const [session] = await sql`
    insert into sessions (workspace_id, title) values (${workspace.id}, 'Locks') returning id`;
  const runId = `run-${randomUUID()}`;
  const token = randomUUID();
  const hash = createHash("sha256").update(token).digest("hex");
  await sql`
    insert into runs (id, session_id, status, assignment, attached, worker_id, token_hash, lease_expires_at)
    values (
      ${runId}, ${session.id}, 'queued',
      ${sql.json({ agent: { id: randomUUID(), name: "Tester" }, history: [] })}, true, 'run-locks-worker', ${hash},
      now() + (${leaseSeconds} * 1000)
    )`;
  return { workspaceId: workspace.id, sessionId: session.id, runId, token };
}

test("two copies of a batch at once are stored once", async (t) => {
  const seeded = await seed();
  // Two copies of one batch at once, as a retried request sends them.
  const batch = () =>
    runsModule.ingestEvents(seeded.runId, seeded.token, [{ type: "run-started", seq: 1 }]);
  const results = await Promise.all([batch(), batch()]);
  assert.deepEqual(results.map((r) => r.value.lastSeq), [1, 1]);
  const started = await sql`
    select 1 from session_events
    where session_id = ${seeded.sessionId} and event->>'type' = 'run-updated'`;
  assert.equal(started.length, 1);
});
