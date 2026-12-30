// The overview's workers: whose they are shown to, and which of the sessions
// they run (docs/architecture.md §5.6). Over HTTP, with this test as the
// workers and the runners.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { finishRun, ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.APEX_CLAIM_WAIT_MS = "400";
process.env.APEX_CLAIM_ACK_MS = "60000";
const { baseUrl } = await startTestServer({ runtime: "container" });
const { call, signUp, makeWorkspace, queueRun, addWorker, settings } = worldOf(baseUrl);
const root = await signUp({ admin: true });
const [ann, mate, ben] = [await signUp({ name: "Ann" }), await signUp({ name: "Mate" }), await signUp({ name: "Ben" })];
const [annSpace, benSpace] = [await makeWorkspace(ann), await makeWorkspace(ben)];
await call(`/organizations/${annSpace.organizationId}/members`, {
  method: "POST",
  headers: ann.headers,
  body: { userId: mate.id, role: "member" },
  status: 201,
});

const overview = async (user) => (await call("/overview", { headers: user.headers, status: 200 })).data.overview;
const workersOf = async (user) =>
  Object.fromEntries((await overview(user)).workers.map((worker) => [worker.id, worker]));
const load = { cpuPercent: 38, memory: { usedBytes: 12e9, totalBytes: 32e9 }, gpuPercents: [45] };

test("everyone sees the workers that take their work, and only the sessions they may open", async () => {
  const anns = await addWorker(root, { organizationId: annSpace.organizationId });
  const open = await addWorker(root);
  const all = ["local", ...[anns.name, open.name].sort()];
  const annRun = await queueRun(annSpace);
  const [claimed] = await anns.claim();
  assert.equal(claimed.runId, annRun.runId);
  const benRun = await queueRun(benSpace);
  const [benClaimed] = await open.claim();
  assert.equal(benClaimed.runId, benRun.runId);
  await sql`update sessions set title = 'Secret of Ben' where id = ${benRun.sessionId}`;
  await anns.beat({ status: ready(0), load }, [{ runId: annRun.runId, attempt: 1, state: "creating" }]);

  // Ann: her organization's and the public ones, with her own session.
  let seen = await workersOf(ann);
  assert.deepEqual(Object.keys(seen), all);
  const { lastSeenAt, sessions, ...rest } = seen[anns.name];
  assert.ok(Date.now() - Date.parse(lastSeenAt) < 30_000);
  assert.deepEqual(rest, {
    id: anns.name,
    organization: { id: annSpace.organizationId, name: rest.organization.name },
    builtIn: false,
    online: true,
    slots: 4,
    active: 1,
    status: ready(0),
    load,
    // Nothing else of the settings, and nothing of what is installed there.
    settings: { enabled: true, slots: 4, runtime: "container", fullAccess: false, engine: "auto", sandbox: false, gpu: false },
    otherRuns: 0,
  });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, annRun.sessionId);
  assert.equal(sessions[0].status, "starting");
  assert.deepEqual(sessions[0].workspace, { id: annSpace.id, name: "W", slug: annSpace.slug });
  assert.deepEqual([seen[open.name].sessions, seen[open.name].otherRuns], [[], 1]);
  assert.deepEqual([seen.local.sessions, seen.local.otherRuns], [[], 0]);

  // Her colleague may not open her chat, and an admin nobody's.
  seen = await workersOf(mate);
  assert.deepEqual(Object.keys(seen), all);
  assert.deepEqual([seen[anns.name].sessions, seen[anns.name].otherRuns], [[], 1]);
  seen = await workersOf(root);
  assert.deepEqual(Object.keys(seen), all, "a server admin sees every worker");
  assert.deepEqual(all.slice(1).map((id) => [seen[id].sessions, seen[id].otherRuns]), [[[], 1], [[], 1]]);

  // Ben: nothing of Ann's organization.
  const bens = await overview(ben);
  assert.deepEqual(bens.workers.map((worker) => worker.id), ["local", open.name]);
  assert.deepEqual(bens.workers[1].sessions.map((session) => session.title), ["Secret of Ben"]);
  assert.equal(bens.totals.onlineWorkers, 1);
  for (const user of [ann, mate, root]) {
    assert.doesNotMatch(JSON.stringify((await overview(user)).workers), new RegExp(`Secret of Ben|${benRun.sessionId}`));
  }

  // The agent begins, and ends.
  const events = await fetch(`${baseUrl}/api/runner/runs/${claimed.runId}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${claimed.token}` },
    body: JSON.stringify({ events: [{ seq: 1, type: "run-started" }] }),
  });
  assert.equal(events.status, 200);
  assert.equal((await workersOf(ann))[anns.name].sessions[0].status, "running");
  await finishRun(baseUrl, claimed, { seq: 2 });
  assert.deepEqual((await workersOf(ann))[anns.name].sessions, []);
  await finishRun(baseUrl, benClaimed);
  assert.equal((await workersOf(ann))[open.name].otherRuns, 0);
});

test("a director session is its owner's alone, and doesn't say where it is anchored", async () => {
  const worker = await addWorker(root, { organizationId: annSpace.organizationId });
  await worker.beat({ status: ready(0) });
  const [{ id }] = await sql`
    insert into sessions (workspace_id, user_id, title, kind)
    values (${annSpace.id}, ${ann.id}, 'Director', 'director') returning id`;
  await sql`
    insert into runs (id, session_id, status, assignment, worker_id, claimed_at, started_at, lease_expires_at)
    values ('run-director', ${id}, 'running', '{}', ${worker.name}, ${Date.now()}, ${Date.now()}, ${Date.now() + 60_000})`;
  const [mine] = (await workersOf(ann))[worker.name].sessions;
  assert.deepEqual([mine.id, mine.workspace, mine.status], [id, null, "running"]);
  const others = (await workersOf(mate))[worker.name];
  assert.deepEqual([others.sessions, others.otherRuns], [[], 1]);
});

test("a worker that went silent is offline, and its last load is not shown as today's", async () => {
  const worker = await addWorker(root);
  await worker.beat({ status: ready(0), load });
  await settings(root, worker.name, { enabled: false });
  assert.deepEqual((await workersOf(ben))[worker.name].load, load);
  assert.equal((await workersOf(ben))[worker.name].settings.enabled, false);
  await sql`update workers set last_seen_at = ${Date.now() - 60_000} where id = ${worker.name}`;
  const { online, active, load: last } = (await workersOf(ben))[worker.name];
  assert.deepEqual([online, active, last], [false, 0, null]);
});
