// Updates (docs/architecture.md §5.10): the external workers follow the server's
// build one at a time, an idle one at once and a busy one only at its time, and the
// admins hear when one can't.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { finishRun, ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const OWN = { id: "sha-000000000002", builtAt: "2026-12-02T05:00:00.000Z" };
const NEXT = "sha-000000000003";
const OLD = "sha-000000000001";
const HOUR = 60 * 60_000;

process.env.APEX_BUILD = OWN.id;
process.env.APEX_BUILT_AT = OWN.builtAt;
const { baseUrl } = await startTestServer({ runtime: "container" });
const { call, signUp, addWorker, makeWorkspace, queueRun, notice } = worldOf(baseUrl);
const updates = await import("../src/server/updates.ts");
const { lastTime, syncWorkerUpdate } = await import("../src/server/worker-updates.ts");
const admin = await signUp({ admin: true });
const workspace = await makeWorkspace(admin);

const get = async () => (await call("/updates", { headers: admin.headers, status: 200 })).data;
const patch = (body, status = 200) => call("/updates", { method: "PATCH", body, headers: admin.headers, status });
const start = (status = 200) => call("/updates/start", { method: "POST", headers: admin.headers, status });
const inbox = async () => [...(await sql`select title, body from inbox_items where user_id = ${admin.id} and sender = 'ApexBuild' order by created_at`)];
/** The time of day from which busy workers may stop: `hours` ago, or in the future. */
const timeWas = (hours) => {
  const at = new Date(Date.now() - hours * HOUR);
  return patch({ minute: at.getUTCHours() * 60 + at.getUTCMinutes() });
};

beforeEach(async () => {
  process.env.APEX_BUILD = OWN.id;
  await sql`delete from server_updates`;
  await sql`delete from external_workers`;
  await sql`delete from workers`;
  await sql`delete from inbox_items`;
});

/** An external worker of a build, as its heartbeats show it. */
async function follower(build = OLD) {
  const worker = await addWorker(admin);
  let version = { build, updatable: true };
  let held = [];
  return {
    ...worker,
    beat: async (update, more = {}) => (await worker.beat({ version, ...(update && { update }), status: ready(), ...more }, held)).update,
    /** From now on it says that it works on this many runs. */
    work: (count) => (held = Array.from({ length: count }, (_, i) => ({ runId: `run-of-${worker.name}-${i}`, attempt: 1, state: "running" }))),
    become: (next) => (version = { build: next, updatable: true }),
    known: async () => (await get()).workers.find(({ id }) => id === worker.name),
  };
}
const reported = (state, message) => ({ build: OWN.id, state, ...(message && { message }) });
const OFFER = { build: OWN.id };

test("server admins see it, and only their browser changes something", async () => {
  const member = await signUp();
  assert.equal((await call("/updates")).status, 401);
  assert.equal((await call("/updates", { headers: member.headers })).status, 403);
  const { data: key } = await call("/api-keys", { method: "POST", body: { name: "K" }, headers: admin.headers });
  const headers = { Authorization: `Bearer ${key.token}` };
  assert.equal((await call("/updates", { headers })).status, 200);
  for (const [url, method] of [["/updates", "PATCH"], ["/updates/start", "POST"]]) {
    assert.equal((await call(url, { method, body: { minute: 1 }, headers })).status, 401, url);
    assert.equal((await call(url, { method, body: { minute: 1 }, headers: member.headers })).status, 403, url);
  }
  assert.deepEqual(await get(), { current: OWN, settings: { minute: 480 }, workers: [] });
  for (const [body, why] of [[{ minute: 1440 }, /minute of the day/], [{ minute: "3" }, /minute of the day/], [{ nothing: 1 }, /no setting "nothing"/], [[], /must be an object/]]) {
    assert.match((await patch(body, 400)).data.error, why);
  }
  assert.deepEqual((await patch({ minute: 90 })).data.settings, { minute: 90 });
});

test("the last time it was that time of day", () => {
  const at = (day, hours, minutes = 0) => new Date(Date.UTC(2031, 5, day, hours, minutes)).toISOString();
  const last = (minute, now) => lastTime(minute, new Date(now)).toISOString();
  assert.equal(last(480, at(2, 8)), at(2, 8));
  assert.equal(last(480, at(2, 7, 59)), at(1, 8));
  assert.equal(last(0, at(2, 0, 1)), at(2, 0));
});

test("a worker without runs follows at once, one after the other", async () => {
  await timeWas(-5);
  const [one, two] = [await follower(), await follower()].sort((a, b) => (a.name < b.name ? -1 : 1));
  // Both have to be there for the first to be chosen.
  two.become(OWN.id);
  await two.beat();
  two.become(OLD);
  assert.deepEqual(await one.beat(), OFFER, "nobody has to ask for it");
  assert.equal(await two.beat(), undefined, "one at a time");
  assert.deepEqual(await one.beat(reported("downloading")), OFFER);
  const { update } = await one.known();
  await one.beat(reported("downloading"));
  assert.equal((await one.known()).update.since, update.since, "since it began");
  await one.beat(reported("waiting"));
  await one.beat(reported("replacing"));
  assert.equal(await two.beat(), undefined);

  one.become(OWN.id);
  assert.equal(await one.beat(), undefined);
  assert.deepEqual([(await one.known()).update, (await one.known()).version], [null, { build: OWN.id, updatable: true }]);
  assert.deepEqual(await two.beat(), OFFER, "now the next one");
});

test("a busy worker goes on as always until it is idle, and doesn't keep an idle one from it", async () => {
  await timeWas(-5);
  const [busy, idle] = [await follower(), await follower()];
  busy.work(2);
  assert.equal(await busy.beat(), undefined);
  assert.equal((await busy.known()).update, null);
  assert.deepEqual(await idle.beat(), OFFER);
  idle.become(OWN.id);
  await idle.beat();
  assert.equal(await busy.beat(), undefined);
  busy.work(0);
  assert.deepEqual(await busy.beat(), OFFER);

  // A run that came while it downloaded goes on, and it takes more: it is told to forget the update.
  busy.work(1);
  assert.deepEqual(await busy.beat(reported("downloading")), OFFER, "nobody waits for a download");
  assert.equal(await busy.beat(reported("waiting")), undefined);
  assert.equal((await busy.known()).update, null);
  assert.equal(await busy.beat(), undefined);
});

test("from its time on a busy worker stops for it, however long that takes and whenever its turn comes", async () => {
  const worker = await follower();
  worker.work(3);
  await timeWas(-1);
  assert.equal(await worker.beat(), undefined);
  // An hour later, the time has passed since it is behind.
  const behind = (hours) => sql`update workers set version = json_set(version, '$.behindSince', ${new Date(Date.now() - hours * HOUR).toISOString()}) where id = ${worker.name}`;
  await timeWas(4);
  assert.equal(await worker.beat(), undefined, "the server was updated after today's time: tomorrow");
  await behind(5);
  assert.deepEqual(await worker.beat(), OFFER);
  assert.deepEqual(await worker.beat(reported("waiting")), OFFER);
  assert.equal((await worker.known()).update.state, "waiting");

  // Another push meanwhile: still behind since then, so it goes for the newer one.
  process.env.APEX_BUILD = NEXT;
  assert.deepEqual(await worker.beat(reported("waiting")), { build: NEXT });
  worker.become(NEXT);
  worker.work(1);
  assert.equal(await worker.beat(), undefined);
  assert.equal((await worker.known()).version.behindSince, undefined, "it caught up, and starts anew with the next one");
});

test("asked for it, a busy worker stops at once", async () => {
  await timeWas(-5);
  const worker = await follower();
  worker.work(2);
  assert.equal(await worker.beat(), undefined);
  await start();
  assert.deepEqual(await worker.beat(), OFFER);
  assert.deepEqual(await worker.beat(reported("waiting")), OFFER);
  // Only for this build.
  process.env.APEX_BUILD = NEXT;
  assert.equal(await worker.beat(), undefined);
});

test("a worker that waits for its runs gets no new ones, and a queued run says why", async () => {
  const worker = await follower();
  await worker.beat();
  const status = { ...ready(), state: "preparing", message: "It is updating ApexBuild and takes no new runs until the last one is over." };
  await worker.beat(reported("waiting"), { status });
  const run = await queueRun(workspace);
  assert.match(await notice(workspace, run, /updating ApexBuild/), /The worker is getting ready: It is updating ApexBuild and takes no new runs/);
  const [claimed] = await (async () => {
    await worker.beat();
    return worker.claim(1);
  })();
  await finishRun(baseUrl, claimed);
});

test("a worker that is its old self after the replacement failed to update, and isn't asked again for hours", async () => {
  const worker = await follower();
  assert.deepEqual(await worker.beat(), OFFER);
  await worker.beat(reported("replacing"));
  worker.work(1);
  assert.deepEqual(await worker.beat(reported("replacing")), OFFER, "that can't be called back");
  worker.work(0);
  assert.equal(await worker.beat(), undefined);
  const { update } = await worker.known();
  assert.equal(update.state, "failed");
  assert.match(update.message, /-updater says why/);
  assert.equal(await worker.beat(), undefined);

  await updates.tellAboutWorkers();
  await updates.tellAboutWorkers();
  const news = await inbox();
  assert.equal(news.length, 1, "told once");
  assert.match(news[0].title, /^Updating the worker w-/);
  const version = { build: OLD, updatable: true };
  const later = (hours) => new Date(Date.now() + hours * HOUR);
  assert.equal(await syncWorkerUpdate(worker.name, { version }, later(5)), undefined);
  assert.deepEqual(await syncWorkerUpdate(worker.name, { version }, later(7)), OFFER);
});

test("asking again tries a failed one at once", async () => {
  const worker = await follower();
  await worker.beat();
  assert.equal(await worker.beat(reported("failed", "no space left")), undefined);
  assert.equal((await worker.known()).update.message, "no space left");
  assert.equal(await worker.beat(), undefined);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await start();
  assert.deepEqual(await worker.beat(), OFFER);
});

test("nothing is asked of a worker that can't or doesn't say, and the admins hear of one that waits long", async () => {
  const plain = await addWorker(admin);
  assert.equal((await plain.beat()).update, undefined);
  assert.equal((await plain.beat({ version: { build: "nonsense", updatable: true } })).update, undefined);
  assert.equal((await plain.beat({ version: { build: OLD, updatable: false, reason: "No socket." } })).update, undefined);
  const { behindSince, ...version } = (await get()).workers[0].version;
  assert.deepEqual(version, { build: OLD, updatable: false, reason: "No socket." });
  assert.ok(behindSince);

  const worker = await follower();
  assert.deepEqual(await worker.beat(), OFFER);
  await worker.beat(reported("waiting"));
  await updates.tellAboutWorkers();
  assert.equal((await inbox()).length, 0);
  await sql`update workers set "update" = json_set("update", '$.since', ${new Date(Date.now() - 4 * HOUR).toISOString()}) where id = ${worker.name}`;
  await updates.tellAboutWorkers();
  await updates.tellAboutWorkers();
  assert.match((await inbox())[0].title, /waits to update/);
  assert.equal((await inbox()).length, 1);
});

test("nobody follows a server that wasn't published", async () => {
  delete process.env.APEX_BUILD;
  assert.equal((await get()).current, null);
  assert.match((await start(409)).data.error, /wasn't started from a published image/);
  const worker = await follower();
  assert.equal(await worker.beat(), undefined);
});
