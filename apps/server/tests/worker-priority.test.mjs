// Which of several workers takes a run (docs/architecture.md §5.6): the one with
// the highest priority that waits for work and could take it. And only the
// workers the run's workspace chose (§5.7). Over HTTP, with this test as the
// worker processes.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

process.env.APEX_QUEUE_CHECK_MS = "200";
// Long enough that a claim which ends early was woken, not timed out.
process.env.APEX_CLAIM_WAIT_MS = "4000";
process.env.APEX_BETWEEN_CLAIMS_MS = "700";
const { baseUrl } = await startTestServer();
const { call, signUp, makeWorkspace, queueRun, notice, addWorker, settings } = worldOf(baseUrl);

const admin = await signUp({ admin: true });
const workspace = await makeWorkspace(admin);

const added = [];
/** A worker that is online, with a priority. */
async function worker(priority, options) {
  const made = await addWorker(admin, options);
  added.push(made.name);
  if (priority) await settings(admin, made.name, { priority });
  await made.beat();
  return made;
}

afterEach(async () => {
  await sql`update runs set status = 'cancelled' where status = 'queued'`;
  await sql`update workspaces set workers = null`;
  for (const name of added.splice(0)) await call(`/workers/${name}`, { method: "DELETE", headers: admin.headers });
});

/** The claim, and what it brought once it is answered. */
function waiting(who, slots = 1) {
  const claim = { ids: null, at: null };
  claim.answer = who.claim(slots).then((runs) => {
    claim.ids = (runs ?? []).map((run) => run.runId);
    claim.at = Date.now();
    return claim.ids;
  });
  // A removed worker's claim ends with an error nobody waits for.
  claim.answer.catch(() => {});
  return claim;
}

/** Until the claims have reached the server and wait there. */
const settled = () => sleep(150);

const choose = (workers, { status = 200, of = workspace } = {}) =>
  call(of.base, { method: "PATCH", body: { workers }, headers: of.user.headers, status });

test("the waiting worker with the highest priority gets the run, whoever asked first", async () => {
  const [low, high, middle] = [await worker(0), await worker(10), await worker(5)];
  const claims = [waiting(low), waiting(middle), waiting(high)];
  await settled();
  const { runId } = await queueRun(workspace);
  assert.deepEqual(await claims[2].answer, [runId]);
  await settled();
  assert.deepEqual([claims[0].ids, claims[1].ids], [null, null]);
});

test("what the first has no room for goes to the next at once", async () => {
  const [low, high] = [await worker(-5), await worker(0)];
  const claims = [waiting(low, 5), waiting(high, 1)];
  await settled();
  const started = Date.now();
  const runs = [await queueRun(workspace), await queueRun(workspace)].map(({ runId }) => runId);
  assert.deepEqual(await claims[1].answer, [runs[0]]);
  assert.deepEqual(await claims[0].answer, [runs[1]]);
  assert.ok(claims[0].at - started < 2_000, `after ${claims[0].at - started} ms`);
});

test("a worker still counts between two claims, and no longer once it stays away", async () => {
  const [low, high] = [await worker(0), await worker(1)];
  const first = await queueRun(workspace);
  // It has room left, so it is back in a moment.
  assert.deepEqual(await waiting(high, 2).answer, [first.runId]);
  const { runId } = await queueRun(workspace);
  const started = Date.now();
  assert.deepEqual(await waiting(low).answer, [runId]);
  const ms = Date.now() - started;
  assert.ok(ms > 300 && ms < 2_000, `after ${ms} ms`);
});

test("a worker that is turned off, or can't run agents, holds nothing back", async () => {
  const [low, high] = [await worker(0), await worker(10)];
  const claims = [waiting(low), waiting(high)];
  await settled();
  await settings(admin, high.name, { enabled: false });
  const { runId } = await queueRun(workspace);
  assert.deepEqual(await claims[0].answer, [runId]);

  await settings(admin, high.name, { enabled: true });
  await high.beat({ status: ready() });
  const again = [waiting(low), waiting(high)];
  await settled();
  // Its status alone wakes the other: the run was there before.
  const second = queueRun(workspace);
  await high.beat({ status: { revision: 1_001, state: "problem", message: "Docker doesn't answer." } });
  const { runId: next } = await second;
  assert.deepEqual((await Promise.race(again.map((claim) => claim.answer))), [next]);
});

test("a worker holds back only what it could take itself", async () => {
  const other = await makeWorkspace(await signUp());
  const [low, theirs] = [await worker(0), await worker(10, { organizationId: other.organizationId })];
  const claims = [waiting(low), waiting(theirs)];
  await settled();
  const { runId } = await queueRun(workspace);
  assert.deepEqual(await claims[0].answer, [runId]);
  const { runId: forThem } = await queueRun(other);
  assert.deepEqual(await claims[1].answer, [forThem]);
});

test("a changed priority counts for claims that already wait", async () => {
  const [a, b] = [await worker(5), await worker(0)];
  const claims = [waiting(a), waiting(b)];
  await settled();
  await settings(admin, b.name, { priority: 6 });
  const { runId } = await queueRun(workspace);
  assert.deepEqual(await claims[1].answer, [runId]);
  assert.equal(claims[0].ids, null);
});

test("model checks go by priority too", async () => {
  const [low, high] = [await worker(0), await worker(3)];
  const claims = [waiting(low), waiting(high)];
  await settled();
  const id = `discovery-${randomUUID()}`;
  await sql`
    insert into model_discoveries (id, workspace_id, user_id, status, trigger, lease_expires_at)
    values (${id}, ${workspace.id}, ${admin.id}, 'queued', 'manual', ${new Date(Date.now() + 3_600_000)})`;
  // A run beside it: the first takes that, and then has no room for the check.
  const { runId } = await queueRun(workspace);
  const [first, second] = [await claims[1].answer, await claims[0].answer];
  assert.deepEqual([...first, ...second].sort(), [id, runId].sort());
  assert.equal(first.length, 1);
});

test("a worker with the server's build gets the model checks before one that is behind", async (t) => {
  const OWN = "sha-000000000002";
  Object.assign(process.env, { APEX_BUILD: OWN, APEX_BUILT_AT: "2026-12-02T05:00:00.000Z" });
  t.after(() => {
    delete process.env.APEX_BUILD;
    delete process.env.APEX_BUILT_AT;
  });
  const [current, behind] = [await worker(0), await worker(50)];
  const version = (build) => ({ version: { build, updatable: false } });
  await current.beat(version(OWN));
  await behind.beat(version("sha-000000000001"));
  const queueCheck = async () => {
    const id = `discovery-${randomUUID()}`;
    await sql`
      insert into model_discoveries (id, workspace_id, user_id, status, trigger, lease_expires_at)
      values (${id}, ${workspace.id}, ${admin.id}, 'queued', 'manual', ${new Date(Date.now() + 3_600_000)})`;
    return id;
  };
  const claims = [waiting(current), waiting(behind)];
  await settled();
  const check = await queueCheck();
  const { runId } = await queueRun(workspace);
  assert.deepEqual(await claims[1].answer, [runId], "its priority still counts for runs");
  assert.deepEqual(await claims[0].answer, [check]);
  // Alone it does them: what it can read is better than nothing.
  await sleep(1_000);
  const second = await queueCheck();
  assert.deepEqual(await waiting(behind).answer, [second]);
});

test("the priority is a whole number from -100 to 100, and no reason to prepare anew", async () => {
  const one = await worker(0);
  for (const priority of [101, -101, 1.5, "5", null]) await settings(admin, one.name, { priority }, 400);
  const { data } = await settings(admin, one.name, { priority: -100 });
  assert.equal(data.settings.priority, -100);
  await one.beat({ status: ready(0) });
  const { runId } = await queueRun(workspace);
  assert.deepEqual(await waiting(one).answer, [runId]);
});

test("a workspace's runs and checks go only to the workers it chose", async () => {
  const [chosen, other] = [await worker(0), await worker(50)];
  const { data } = await choose([chosen.name]);
  assert.deepEqual(data.workspace.workers, [chosen.name]);
  const claims = [waiting(chosen, 2), waiting(other, 2)];
  await settled();
  const { runId } = await queueRun(workspace);
  assert.deepEqual(await claims[0].answer, [runId]);
  await settled();
  assert.equal(claims[1].ids, null);

  // Another workspace isn't concerned.
  const elsewhere = await makeWorkspace(admin);
  const { runId: free } = await queueRun(elsewhere);
  assert.deepEqual(await claims[1].answer, [free]);
});

test("a run says that it waits for its chosen worker, and starts once any may take it", async () => {
  const [here, away, spare] = [await worker(0), await worker(0), await worker(0)];
  await choose([away.name]);
  await sql`update workers set last_seen_at = ${new Date(Date.now() - 3_600_000)} where id = ${away.name}`;
  const claim = waiting(here);
  await settled();
  const run = await queueRun(workspace);
  const text = await notice(workspace, run, /runs only on "/);
  assert.ok(text.includes(`"${away.name}"`) && /isn't available/.test(text), text);

  await choose([away.name, spare.name].sort());
  await sql`update workers set last_seen_at = ${new Date(Date.now() - 3_600_000)} where id = ${spare.name}`;
  assert.match(await notice(workspace, run, /none of them is available/), /runs only on "w-.+" and "w-.+", and none/);
  await choose(["local"]);
  await notice(workspace, run, /runs only on the built-in worker, which isn't available\. This run is queued and starts as soon as it is/);
  assert.equal(claim.ids, null);

  await choose(null);
  assert.deepEqual(await claim.answer, [run.runId]);
});

test("a chosen worker that is removed stays chosen: others don't take the work unasked", async () => {
  const [gone, other] = [await worker(0), await worker(0)];
  await choose([gone.name]);
  await call(`/workers/${gone.name}`, { method: "DELETE", headers: admin.headers, status: 200 });
  const claim = waiting(other);
  const run = await queueRun(workspace);
  await notice(workspace, run, /isn't available/);
  assert.equal(claim.ids, null);
  // It may stay beside another one.
  await choose([gone.name, other.name]);
  assert.deepEqual(await claim.answer, [run.runId]);
});

test("a director's run doesn't go by what one workspace chose", async () => {
  const [chosen, other] = [await worker(0), await worker(0)];
  await choose([chosen.name]);
  const id = `run-${randomUUID()}`;
  const [{ id: sessionId }] = await sql`
    insert into sessions (workspace_id, user_id, title, kind, active_run)
    values (${workspace.id}, ${admin.id}, 'Director', 'director', ${{ id, status: "queued", trigger: "user" }}) returning id`;
  await sql`
    insert into runs (id, session_id, status, assignment, lease_expires_at)
    values (${id}, ${sessionId}, 'queued',
      ${{ runId: id, sessionId, role: "director", agent: { id: randomUUID(), name: "Director" } }}, ${new Date()})`;
  assert.deepEqual(await waiting(other).answer, [id]);
});

test("a workspace's image is made only by the workers it chose", async () => {
  const [chosen, other] = [await worker(0), await worker(0)];
  await call(`${workspace.base}/image`, {
    method: "PUT", body: { kind: "registry", image: "ubuntu:24.04" }, headers: admin.headers, status: 200,
  });
  const wanted = async (who) => (await who.beat({ images: [] })).images.length;
  assert.deepEqual([await wanted(chosen), await wanted(other)], [1, 1]);
  await choose([chosen.name]);
  assert.deepEqual([await wanted(chosen), await wanted(other)], [1, 0]);
  await call(`${workspace.base}/image`, { method: "PUT", body: { kind: "default" }, headers: admin.headers, status: 200 });
});

test("an admin chooses among the workers there for the workspace", async () => {
  const stranger = await signUp();
  const theirs = await makeWorkspace(stranger);
  const [mine, foreign] = [await worker(0), await worker(0, { organizationId: theirs.organizationId })];
  const { data } = await call(`${workspace.base}/workers`, { headers: admin.headers, status: 200 });
  assert.deepEqual(data.workers.map(({ id }) => id), ["local", mine.name]);
  assert.deepEqual(data.workers[1], { id: mine.name, builtIn: false, online: true, enabled: true });

  await choose([foreign.name], { status: 400 });
  await choose(["nobody"], { status: 400 });
  await choose([], { status: 400 });
  await choose("local", { status: 400 });
  await choose([5], { status: 400 });
  assert.deepEqual((await choose([mine.name, "local", mine.name])).data.workspace.workers, ["local", mine.name].sort());

  // Not for people outside the workspace, and not for its members who aren't admins.
  assert.equal((await call(`${workspace.base}/workers`, { headers: stranger.headers })).status, 404);
  await sql`insert into organization_members (organization_id, user_id, role) values (${workspace.organizationId}, ${stranger.id}, 'member')`;
  await sql`insert into workspace_members (workspace_id, user_id, role) values (${workspace.id}, ${stranger.id}, 'member')`;
  assert.equal((await call(`${workspace.base}/workers`, { headers: stranger.headers })).status, 403);
});
