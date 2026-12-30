// Updates from the app (docs/architecture.md §5.10): finding a newer build,
// copying the database, asking for the restart, what the next process makes of it,
// and that the workers follow one at a time. The registry and Coolify are fakes.
import { dataDir } from "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";

const OWN = { id: "sha-000000000002", builtAt: "2026-12-02T05:00:00.000Z" };
const NEXT = { id: "sha-000000000003", builtAt: "2026-12-03T05:00:00.000Z" };
const OLD = "sha-000000000001";

/** What the registry has as `latest`, and what Coolify answers. */
const world = { latest: null, down: false, restarts: [], answer: 200 };
const digest = (letter) => `sha256:${letter.repeat(64)}`;
const outside = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url, "http://x");
  const json = (body, status = 200) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  if (pathname === "/restart") {
    world.restarts.push({ method: request.method, token: request.headers.authorization, latest: searchParams.get("latest") });
    if (world.answer === 302) return response.writeHead(302, { Location: "/elsewhere" }).end();
    return json({ message: world.answer === 200 ? "queued" : "Missing required permissions: deploy" }, world.answer);
  }
  if (world.down) return json({}, 503);
  if (pathname === "/token") return json({ token: searchParams.get("scope") === "repository:daethalus/apexbuild:pull" ? "anonymous" : "" });
  if (request.headers.authorization !== "Bearer anonymous") return json({}, 401);
  const base = "/v2/daethalus/apexbuild";
  if (pathname === `${base}/manifests/latest`) {
    return json({
      manifests: [
        { digest: digest("a"), platform: { os: "unknown", architecture: "unknown" } },
        ...["amd64", "arm64"].map((architecture) => ({ digest: digest("b"), platform: { os: "linux", architecture } })),
      ],
    });
  }
  if (pathname === `${base}/manifests/${digest("b")}`) return json({ config: { digest: digest("c") } });
  if (pathname === `${base}/blobs/${digest("c")}`) {
    const env = world.latest ? [`APEX_BUILD=${world.latest.id}`, `APEX_BUILT_AT=${world.latest.builtAt}`] : ["PATH=/bin"];
    return json({ config: { Env: env } });
  }
  json({}, 404);
}).listen(0, "127.0.0.1");
await new Promise((resolve) => outside.once("listening", resolve));
after(() => outside.close());
const outsideUrl = `http://127.0.0.1:${outside.address().port}`;

process.env.APEX_UPDATE_REGISTRY_URL = outsideUrl;
process.env.APEX_BUILD = OWN.id;
process.env.APEX_BUILT_AT = OWN.builtAt;
process.env.COOLIFY_RESOURCE_UUID = "abc123";
const { baseUrl } = await startTestServer({ runtime: "container" });
const { call, signUp, addWorker, makeWorkspace, queueRun, notice } = worldOf(baseUrl);
const updates = await import("../src/server/updates.ts");
const { syncWorkerUpdate } = await import("../src/server/worker-updates.ts");
const admin = await signUp({ admin: true });
const workspace = await makeWorkspace(admin);

const get = async () => (await call("/updates", { headers: admin.headers, status: 200 })).data;
const patch = (body, status = 200) => call("/updates", { method: "PATCH", body, headers: admin.headers, status });
const start = (what, status = 200) => call("/updates/start", { method: "POST", body: { what }, headers: admin.headers, status });
const inbox = async () => [...(await sql`select title, body from inbox_items where user_id = ${admin.id} and sender = 'ApexBuild' order by created_at`)];
const copies = () => (existsSync(path.join(dataDir, "before-update")) ? readdirSync(path.join(dataDir, "before-update")).sort() : []);
const until = async (what, check) => {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Waited in vain: ${what}`);
};
const serverState = (state) => until(`the update is ${state}`, async () => (await get()).server?.state === state && get());

beforeEach(async () => {
  await updates.updateWork();
  Object.assign(world, { latest: NEXT, down: false, restarts: [], answer: 200 });
  process.env.APEX_BUILD = OWN.id;
  process.env.APEX_BUILT_AT = OWN.builtAt;
  await sql`delete from server_updates`;
  await sql`delete from external_workers`;
  await sql`delete from workers`;
  await sql`delete from inbox_items`;
});
const RESTART = { restartUrl: `${outsideUrl}/restart?latest=true`, restartToken: "3|secret-token" };

test("server admins see it; settings and starts only from a browser", async () => {
  const member = await signUp();
  assert.equal((await call("/updates")).status, 401);
  assert.equal((await call("/updates", { headers: member.headers })).status, 403);
  const { data: key } = await call("/api-keys", { method: "POST", body: { name: "K" }, headers: admin.headers });
  const headers = { Authorization: `Bearer ${key.token}` };
  assert.equal((await call("/updates", { headers })).status, 200);
  assert.equal((await call("/updates", { method: "PATCH", body: RESTART, headers })).status, 401);
  assert.equal((await call("/updates/start", { method: "POST", body: { what: "server" }, headers })).status, 401);
  for (const [url, method] of [["/updates", "PATCH"], ["/updates/check", "POST"], ["/updates/start", "POST"]]) {
    assert.equal((await call(url, { method, body: {}, headers: member.headers })).status, 403, url);
  }
  assert.deepEqual(await get(), {
    current: OWN, newest: null, checkedAt: null, checkError: null,
    settings: { automatic: false, minute: 180, restartUrl: null, restartTokenHint: null },
    coolifyResource: "abc123", server: null, workers: [], workersFollow: false,
  });
});

test("the settings: checked, and the token is never given back nor sent to another server", async () => {
  assert.match((await patch({ automatic: true }, 400)).data.error, /how this server is restarted first/);
  for (const [body, why] of [
    [{ restartUrl: "ftp://x" }, /https:\/\/ or http:\/\//], [{ restartUrl: "https://user:pass@x" }, /user and password/],
    [{ minute: 1440 }, /minute of the day/], [{ minute: "3" }, /minute of the day/], [{ automatic: "yes" }, /true or false/],
    [{ restartToken: "two words" }, /can't be a token/], [{ nothing: 1 }, /no setting "nothing"/], [[], /must be an object/],
  ]) assert.match((await patch(body, 400)).data.error, why, JSON.stringify(body));

  const { data } = await patch({ ...RESTART, automatic: true, minute: 480 });
  assert.deepEqual(data.settings, { automatic: true, minute: 480, restartUrl: RESTART.restartUrl, restartTokenHint: "oken" });
  assert.ok(!JSON.stringify(data).includes("secret-token"));
  const [row] = await sql`select * from server_updates`;
  assert.ok(!JSON.stringify(row).includes("secret-token"));
  assert.equal((await patch({ restartUrl: `${outsideUrl}/other` })).data.settings.restartTokenHint, "oken", "the same server");
  assert.equal((await patch({ restartUrl: "https://elsewhere.example.com/x" })).data.settings.restartTokenHint, null);
  assert.match((await patch({ restartUrl: null }, 400)).data.error, /restarted first/, "automatic needs it");
});

test("a look for a newer build says what there is, or why it couldn't", async () => {
  const look = async () => (await call("/updates/check", { method: "POST", headers: admin.headers, status: 200 })).data;
  const found = await look();
  assert.deepEqual([found.newest, found.checkError], [NEXT, null]);
  world.down = true;
  const failed = await look();
  assert.match(failed.checkError, /answered 503/);
  assert.deepEqual(failed.newest, NEXT, "what was found stays");
  Object.assign(world, { down: false, latest: null });
  assert.deepEqual([(await look()).newest, (await look()).checkError], [null, null], "published before there were updates");
});

test("an update copies the database, asks for the restart, and is done when the new build runs", async () => {
  assert.match((await start("server", 409)).data.error, /restarted first/);
  await patch(RESTART);
  world.latest = OWN;
  assert.match((await start("server", 409)).data.error, /newest version/);
  world.latest = { id: OLD, builtAt: "2026-12-01T05:00:00.000Z" };
  assert.match((await start("server", 409)).data.error, /newest version/, "never to an older one");
  world.latest = NEXT;
  await start("server");
  const { server } = await serverState("restarting");
  assert.deepEqual([server.build, server.from, server.error], [NEXT.id, OWN.id, null]);
  await until("the request", () => world.restarts.length);
  assert.deepEqual(world.restarts, [{ method: "POST", token: "Bearer 3|secret-token", latest: "true" }]);

  assert.deepEqual(copies().map((name) => name.replace(/\d{8}T\d{6}Z/, "TIME")), [`apex-TIME-${OWN.id}.db`]);
  assert.equal(path.dirname(server.copy), path.join(dataDir, "before-update"));
  if (process.platform !== "win32") assert.equal(statSync(path.dirname(server.copy)).mode & 0o777, 0o700);
  const copy = new DatabaseSync(server.copy, { readOnly: true });
  assert.equal(copy.prepare("select count(*) n from users where id = ?").get(admin.id).n, 1, "also what was only in the WAL");
  assert.equal(copy.prepare("pragma integrity_check").get().integrity_check, "ok");
  copy.close();
  assert.match((await start("server", 409)).data.error, /under way/);

  // The next process is the new build.
  process.env.APEX_BUILD = NEXT.id;
  process.env.APEX_BUILT_AT = NEXT.builtAt;
  await updates.settleServerUpdate();
  assert.equal((await get()).server.state, "done");
  assert.deepEqual(await inbox(), []);
});

test("only two copies stay, and nothing else in their folder goes", async () => {
  const { copyDatabase, copiesDirectory } = await import("../src/server/database-copy.ts");
  writeFileSync(path.join(copiesDirectory(), "mine.db"), "x");
  writeFileSync(path.join(copiesDirectory(), "apex-cut-off.db.part"), "x");
  for (const day of [1, 2, 3]) await copyDatabase(OLD, new Date(Date.UTC(2030, 0, day)));
  assert.deepEqual(copies(), [`apex-20300102T000000Z-${OLD}.db`, `apex-20300103T000000Z-${OLD}.db`, "mine.db"]);
});

test("a restart that is refused, or brings the same image again, is a failure the admins hear of", async () => {
  await patch(RESTART);
  for (const [answer, why] of [[403, /answered 403 .*Missing required permissions: deploy/], [302, /answered 302/]]) {
    world.answer = answer;
    await start("server");
    assert.match((await serverState("failed")).server.error, why);
  }
  await updates.updateWork();
  assert.equal((await inbox()).length, 2, "and each could be tried again at once");
  world.answer = 200;
  await sql`delete from inbox_items`;
  await start("server");
  await serverState("restarting");
  await updates.settleServerUpdate();
  assert.match((await get()).server.error, /with the same image\. Its image has to be .*:latest/);
  assert.equal((await inbox()).length, 1);
});

test("accepted, but nothing happens: that is a failure too, after a while", async () => {
  await patch(RESTART);
  await start("server");
  await serverState("restarting");
  await until("the request", () => world.restarts.length);
  await updates.updateTick(new Date(Date.now() + 10 * 60_000));
  assert.equal((await get()).server.state, "restarting");
  await updates.updateTick(new Date(Date.now() + 21 * 60_000));
  assert.match((await get()).server.error, /still the old one/);
});

test("automatic: once a day at its time, not when it is turned on, and not hours later", async () => {
  const at = (days, hours, minutes = 0) => new Date(Date.UTC(2031, 5, 1 + days, hours, minutes));
  assert.equal(updates.lastDue(480, at(1, 8)).toISOString(), at(1, 8).toISOString());
  assert.equal(updates.lastDue(480, at(1, 7, 59)).toISOString(), at(0, 8).toISOString());

  await patch({ ...RESTART, automatic: true, minute: 480 });
  const { changeUpdateSettings } = await import("../src/server/updates-store.ts");
  await changeUpdateSettings({ automatic: false });
  await changeUpdateSettings({ automatic: true }, at(0, 8, 30));
  const tried = async (now) => {
    const { checkedAt } = await get();
    await updates.updateTick(now);
    return (await get()).checkedAt !== checkedAt;
  };
  world.latest = OWN;
  assert.equal(await tried(at(0, 8, 31)), false, "today's was before it was turned on");
  assert.equal(await tried(at(1, 11, 1)), false, "the server was off at the time");
  assert.equal(await tried(at(2, 7, 59)), false);
  assert.equal(await tried(at(2, 8, 1)), true);
  assert.equal(await tried(at(2, 8, 2)), false, "nothing newer: done for the day");
  world.down = true;
  assert.equal(await tried(at(3, 8, 1)), true);
  assert.equal(await tried(at(3, 8, 2)), false, "a registry that is down gets a pause");
  Object.assign(world, { down: false, latest: NEXT });
  assert.equal(await tried(at(3, 8, 12)), true);
  await serverState("restarting");
});

/** An external worker of a build, as its heartbeats show it. */
async function follower(build = OLD) {
  const worker = await addWorker(admin);
  let version = { build, updatable: true };
  return {
    ...worker,
    beat: async (update, sandboxes = [], more = {}) => (await worker.beat({ version, ...(update && { update }), status: ready(), ...more }, sandboxes)).update,
    become: (next) => (version = { build: next, updatable: true }),
    known: async () => (await get()).workers.find(({ id }) => id === worker.name),
    process: worker.process,
  };
}
const reported = (state, message) => ({ build: OWN.id, state, ...(message && { message }) });

test("workers follow one after the other, the idle one first, and the server waits for them", async () => {
  const [busy, idle] = [await follower(), await follower()];
  await queueRun(workspace);
  const [claimed] = await busy.claim(1);
  const held = [{ runId: claimed.runId, attempt: claimed.attempt, state: "running" }];
  assert.equal(await busy.beat(undefined, held), undefined, "nobody asked for it");
  assert.equal(await idle.beat(), undefined);
  await start("workers");
  assert.equal(await busy.beat(undefined, held), undefined, "the idle one is first");
  assert.deepEqual(await idle.beat(), { build: OWN.id });
  assert.equal(await busy.beat(undefined, held), undefined);
  assert.deepEqual(await idle.beat(reported("downloading")), { build: OWN.id });
  const { update } = await idle.known();
  assert.equal(update.state, "downloading");
  await idle.beat(reported("downloading"));
  assert.equal((await idle.known()).update.since, update.since, "since it began");
  await idle.beat(reported("replacing"));
  assert.equal(await busy.beat(undefined, held), undefined);

  idle.become(OWN.id);
  assert.equal(await idle.beat(), undefined);
  assert.equal((await idle.known()).update, null);
  assert.deepEqual(await busy.beat(undefined, held), { build: OWN.id }, "now the next one");
  await patch({ ...RESTART, automatic: true, minute: 480 });
  await sql`update server_updates set state = json_remove(state, '$.doneUntil')`;
  await busy.beat(reported("waiting"), held);
  const { checkedAt } = await get();
  // Its lease is short: the time of the tick is now, and the update is due.
  const now = new Date();
  await patch({ minute: now.getUTCHours() * 60 + now.getUTCMinutes() });
  await sql`update server_updates set state = json_remove(state, '$.doneUntil')`;
  await updates.updateTick(now);
  assert.equal((await get()).checkedAt, checkedAt, "the server isn't updated while a worker is on its way");
  busy.become(OWN.id);
  await busy.beat(undefined, held);
  await updates.updateTick(now);
  assert.notEqual((await get()).checkedAt, checkedAt);
});

test("a worker that waits for its runs gets no new ones, and a queued run says why", async () => {
  const worker = await follower();
  await start("workers");
  await worker.beat();
  const status = { ...ready(), state: "preparing", message: "It is updating ApexBuild and takes no new runs until the last one is over." };
  await worker.beat(reported("waiting"), [], { status });
  const run = await queueRun(workspace);
  assert.match(await notice(workspace, run, /updating ApexBuild/), /The worker is getting ready: It is updating ApexBuild and takes no new runs/);
});

test("a worker that is its old self after the replacement failed to update, and isn't asked again for hours", async () => {
  const worker = await follower();
  await patch({ ...RESTART, automatic: true });
  assert.deepEqual(await worker.beat(), { build: OWN.id });
  await worker.beat(reported("replacing"));
  assert.equal(await worker.beat(), undefined);
  const { update } = await worker.known();
  assert.equal(update.state, "failed");
  assert.match(update.message, /-updater says why/);
  assert.equal(await worker.beat(), undefined);

  await updates.updateTick();
  await updates.updateTick();
  const news = await inbox();
  assert.equal(news.length, 1, "told once");
  assert.match(news[0].title, /^Updating the worker w-/);
  const version = { build: OLD, updatable: true };
  const later = (hours) => new Date(Date.now() + hours * 60 * 60_000);
  assert.equal(await syncWorkerUpdate(worker.name, { version }, later(5)), undefined);
  assert.deepEqual(await syncWorkerUpdate(worker.name, { version }, later(7)), { build: OWN.id });
});

test("asking again tries a failed one at once", async () => {
  const worker = await follower();
  await start("workers");
  await worker.beat();
  assert.equal(await worker.beat(reported("failed", "no space left")), undefined);
  assert.equal((await worker.known()).update.message, "no space left");
  assert.equal(await worker.beat(), undefined);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await start("workers");
  assert.deepEqual(await worker.beat(), { build: OWN.id });
});

test("nothing is asked of a worker that can't, says nothing, or waits long: of that the admins hear", async () => {
  await patch({ ...RESTART, automatic: true });
  const plain = await addWorker(admin);
  assert.equal((await plain.beat()).update, undefined);
  assert.equal((await plain.beat({ version: { build: "nonsense", updatable: true } })).update, undefined);
  assert.equal((await plain.beat({ version: { build: OLD, updatable: false, reason: "No socket." } })).update, undefined);
  const { version } = (await get()).workers[0];
  assert.deepEqual(version, { build: OLD, updatable: false, reason: "No socket." });

  const worker = await follower();
  assert.deepEqual(await worker.beat(), { build: OWN.id });
  await worker.beat(reported("waiting"));
  await updates.updateTick();
  assert.equal((await inbox()).length, 0);
  await sql`update workers set "update" = json_set("update", '$.since', ${new Date(Date.now() - 4 * 60 * 60_000).toISOString()}) where id = ${worker.name}`;
  await updates.updateTick();
  await updates.updateTick();
  assert.match((await inbox())[0].title, /waits to update/);
  assert.equal((await inbox()).length, 1);
});

test("a server that wasn't published knows no updates", async () => {
  delete process.env.APEX_BUILD;
  assert.equal((await get()).current, null);
  await patch(RESTART);
  assert.match((await start("server", 409)).data.error, /wasn't started from a published image/);
  assert.match((await start("workers", 409)).data.error, /wasn't started from a published image/);
  const worker = await follower();
  assert.equal(await worker.beat(), undefined);
});
