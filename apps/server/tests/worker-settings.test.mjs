// Worker settings made in the app (docs/runtimes.md §2): who changes them, how a
// worker gets them, and that only a worker which follows them gets runs.
import { dataDir } from "./helpers/env.ts";
import { apiWith, LOCAL, localOwner, startOn } from "./helpers/process.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

process.env.APEX_QUEUE_CHECK_MS = "200";
process.env.APEX_CLAIM_WAIT_MS = "400";
process.env.APEX_CLAIM_ACK_MS = "60000";
// Never reached by waiting: a test moves the times of a claim back instead.
process.env.APEX_PROVISION_LEASE_MS = "60000";
process.env.APEX_MAX_PROVISION_MS = "600000";
const { baseUrl } = await startTestServer({ runtime: "container" });
const { call, signUp, makeWorkspace, queueRun, notice, addWorker, settings } = worldOf(baseUrl);
const admin = await signUp({ admin: true });
const workspace = await makeWorkspace(admin);

const listed = async (id) =>
  (await call("/workers", { headers: admin.headers })).data.workers.find((worker) => worker.id === id);
/** Each test's workers go, so the next one's are alone. */
const remove = (...workers) =>
  Promise.all(workers.map((w) => call(`/workers/${w.name}`, { method: "DELETE", headers: admin.headers, status: 200 })));

test("a server admin's browser changes settings, nobody and nothing else", async () => {
  const worker = await addWorker(admin);
  const member = await signUp();
  const patch = { slots: 2 };
  const url = `/workers/${worker.name}/settings`;
  assert.equal((await call(url, { method: "PATCH", body: patch })).status, 401);
  assert.equal((await call(url, { method: "PATCH", body: patch, headers: member.headers })).status, 403);
  const { data: key } = await call("/api-keys", { method: "POST", body: { name: "K" }, headers: admin.headers });
  const bearer = { Authorization: `Bearer ${key.token}` };
  assert.equal((await call("/workers", { headers: bearer })).status, 200, "a key may look");
  assert.equal((await call(url, { method: "PATCH", body: patch, headers: bearer })).status, 401, "but not change");

  const { data } = await settings(admin, worker.name, { slots: 2, sessionData: { keepDays: 7 } });
  assert.equal(data.id, worker.name);
  assert.equal(data.settings.slots, 2);
  assert.deepEqual(data.settings.sessionData, { compactAfterHours: 24, keepDays: 7, subagentKeepDays: 3, maxGb: null });
  assert.equal(data.settings.runtime, "container");
  assert.deepEqual((await listed(worker.name)).settings, data.settings);

  assert.deepEqual((await settings(admin, worker.name, { sandbox: true, gpu: true }, 400)).data, {
    error: "A sandbox can't have a GPU. Turn one of them off.",
  });
  assert.equal((await settings(admin, worker.name, { slot: 1 }, 400)).data.error, 'There is no setting "slot".');
  assert.equal((await settings(admin, "nobody", patch, 404)).data.error, "Worker not found");
  assert.equal((await listed(worker.name)).settings.slots, 2);
  await remove(worker);
  assert.equal((await sql`select * from worker_settings where worker_id = ${worker.name}`).length, 0);
});

test("the built-in worker is always listed, with settings of its own", async () => {
  const before = await listed("local");
  assert.equal(before.builtIn, true);
  assert.equal(before.settings.runtime, "container", "the default online");
  assert.equal(before.status, null);
  const { data: off } = await settings(admin, "local", { enabled: false });
  assert.equal(off.settings.enabled, false);
  assert.equal(off.revision, before.revision + 1, "which status.revision reaches once it follows them");
  assert.equal((await settings(admin, "local", { enabled: true })).data.settings.enabled, true);
});

test("a worker gets its settings with the next heartbeat; the revision grows with changes alone", async () => {
  const worker = await addWorker(admin);
  const first = await worker.beat();
  assert.equal(first.workerId, worker.name);
  assert.match(first.installId, /^[0-9a-f]{32}$/);
  assert.equal(first.settings.revision, 0);
  assert.equal(first.settings.value.runtime, "container");
  assert.deepEqual(first.images, []);
  assert.ok(!("sessionData" in first), "only in answer to a report");

  await settings(admin, worker.name, { gpu: true });
  const second = await worker.beat();
  assert.deepEqual([second.settings.revision, second.settings.value.gpu], [1, true]);
  assert.equal(second.installId, first.installId);
  await settings(admin, worker.name, { gpu: true });
  assert.equal((await worker.beat()).settings.revision, 1, "saving the same is no change");
  await remove(worker);
});

const found = { available: true, detail: "29.1.3" };
const missing = { available: false, reason: "No /dev/kvm." };
const unknown = { available: false, reason: "Not known yet.", unknown: true };
const load = {
  cpuPercent: 38,
  memory: { usedBytes: 12e9, totalBytes: 32e9 },
  disk: { readBytesPerSecond: 13e6, writtenBytesPerSecond: 0 },
  gpuPercents: [0, 97],
};
const capabilities = { platform: "linux", arch: "x64", docker: found, podman: missing, sandbox: missing, gpu: unknown };

test("what a worker reports is shown, and forgotten when another process takes over", async () => {
  const worker = await addWorker(admin);
  await worker.beat({
    capabilities,
    status: { revision: 0, state: "problem", message: "Docker  doesn't\nanswer." },
    load,
    sessionData: { items: [] },
  });
  let info = await listed(worker.name);
  assert.deepEqual(info.capabilities, capabilities);
  assert.deepEqual(info.status, { revision: 0, state: "problem", message: "Docker doesn't answer." });
  assert.deepEqual(info.load, load);
  assert.equal(info.sessionData, null, "it keeps none");
  await worker.beat();
  assert.deepEqual((await listed(worker.name)).capabilities, capabilities, "a report without them changes nothing");

  await worker.process().beat({ status: ready(0) });
  info = await listed(worker.name);
  assert.equal(info.capabilities, null);
  assert.equal(info.load, null);
  assert.equal(info.status.state, "ready");
  assert.ok(!("sessionData" in info), "not known yet, which isn't none");
  await remove(worker);
});

test("a malformed report is dropped and the worker keeps its lease", async () => {
  const worker = await addWorker(admin);
  await worker.beat({ capabilities, status: ready(0), load });
  for (const bad of [
    { capabilities: { platform: "linux" }, status: "ready", images: "none", sessionData: [] },
    { capabilities: 5, status: { revision: -1, state: "ready" }, load: "high", images: [5, { id: "x", state: "ready" }], sessionData: null },
    { capabilities: null, status: { revision: 1, state: "fine" }, images: null, sessionData: { items: "x" } },
  ]) {
    const answer = await worker.beat(bad);
    assert.ok(!("sessionData" in answer));
  }
  const info = await listed(worker.name);
  assert.equal(info.online, true);
  assert.deepEqual(info.capabilities, capabilities);
  assert.deepEqual(info.status, ready(0));
  assert.deepEqual(info.load, load);
  // Of a load only what can't be read is dropped.
  for (const [bad, kept] of [
    [{ cpuPercent: 101, memory: load.memory }, { memory: load.memory }],
    [{ cpuPercent: 5, memory: { usedBytes: 2, totalBytes: 1 } }, { cpuPercent: 5 }],
    [{ cpuPercent: "5", memory: { usedBytes: -1, totalBytes: 1 } }, {}],
    [{ cpuPercent: 5, disk: { readBytesPerSecond: 1 } }, { cpuPercent: 5 }],
    [{ disk: { readBytesPerSecond: -1, writtenBytesPerSecond: 1.5 } }, {}],
    [{ cpuPercent: 5, gpuPercents: [50, 101] }, { cpuPercent: 5 }],
    [{ cpuPercent: 5, gpuPercents: [] }, { cpuPercent: 5 }],
    [{ cpuPercent: 5, gpuPercents: "50" }, { cpuPercent: 5 }],
  ]) {
    await worker.beat({ load: bad });
    assert.deepEqual((await listed(worker.name)).load, kept);
  }
  await remove(worker);
});

test("only a worker that is on and ready by its settings claims; the session says why the run waits", async () => {
  const worker = await addWorker(admin);
  await worker.beat();
  await settings(admin, worker.name, { enabled: false });
  const run = await queueRun(workspace);
  assert.deepEqual(await worker.claim(), []);
  assert.equal(
    await notice(workspace, run, /turned off/),
    "The worker is turned off. This run is queued and starts as soon as a server admin turns one on in Server settings → Workers."
  );
  await settings(admin, worker.name, { enabled: true });

  await worker.beat({ status: { revision: 2, state: "preparing", message: "Pulling the image." } });
  assert.deepEqual(await worker.claim(), []);
  assert.equal(
    await notice(workspace, run, /getting ready/),
    "The worker is getting ready: Pulling the image. This run is queued and starts when that is done."
  );
  await worker.beat({ status: { revision: 2, state: "problem", message: "Docker doesn't answer. Is it running?" } });
  assert.deepEqual(await worker.claim(), []);
  assert.equal(
    await notice(workspace, run, /problem/),
    "The worker has a problem and takes no runs: Docker doesn't answer. Is it running? This run is queued and starts as soon as that is solved. A server admin can change how agents run in Server settings → Workers."
  );

  // Ready, but by settings that would have run it without the sandbox.
  await worker.beat({ status: ready(2) });
  await settings(admin, worker.name, { sandbox: true });
  assert.deepEqual(await worker.claim(), []);
  await notice(workspace, run, /applies its new settings/);
  // What counts at once doesn't hold it up.
  await worker.beat({ status: ready(3) });
  await settings(admin, worker.name, { slots: 7 });
  const [claimed] = await worker.claim();
  assert.equal(claimed.runId, run.runId);
  assert.deepEqual(claimed.session, { id: run.sessionId, kind: "chat" });
  assert.ok(!("imageId" in claimed));
  await remove(worker);
});

test("a waiting claim wakes when the worker is turned on or becomes ready", async () => {
  const worker = await addWorker(admin);
  await worker.beat({ status: { revision: 0, state: "preparing" } });
  await call(`/sessions/${(await queueRun(workspace)).sessionId}`, { headers: admin.headers });
  const claim = worker.claim();
  await sleep(100);
  await worker.beat({ status: ready(0) });
  assert.ok((await claim).length > 0);

  // From ready to ready, once it follows the new settings.
  await settings(admin, worker.name, { sandbox: true });
  await queueRun(workspace);
  const next = worker.claim();
  await sleep(100);
  await worker.beat({ status: ready(1) });
  assert.ok((await next).length > 0);
  await remove(worker);
});

test("a model check's sandbox gets the same time to be created", async () => {
  const worker = await addWorker(admin);
  await sql`update runs set status = 'cancelled' where status = 'queued'`;
  await worker.beat();
  const asked = await call(`${workspace.base}/runtimes/discovery`, { method: "POST", headers: admin.headers });
  assert.ok(asked.status < 300, JSON.stringify(asked.data));
  const check = (await worker.claim()).find((claimed) => claimed.runId.startsWith("discovery-"));
  assert.ok(check);
  assert.ok(!("session" in check));
  await sql`update model_discoveries set lease_expires_at = ${Date.now() + 25_000} where id = ${check.runId}`;
  await worker.beat({}, [{ runId: check.runId, attempt: check.attempt, state: "creating" }]);
  const [row] = await sql`select * from model_discoveries where id = ${check.runId}`;
  assert.ok(row.lease_expires_at.getTime() > Date.now() + 40_000, "extended");
  assert.deepEqual([row.worker_id, row.dispatch_attempts], [worker.name, check.attempt]);
  await remove(worker);
});

test("while a worker says it still creates a sandbox its claim is kept, up to a limit", async () => {
  const worker = await addWorker(admin);
  await worker.beat();
  await sql`update runs set status = 'cancelled' where status = 'queued'`;
  const run = await queueRun(workspace);
  const [claimed] = await worker.claim();
  assert.equal(claimed.runId, run.runId);
  const creating = [{ runId: run.runId, attempt: 1, state: "creating" }];
  /** What a claim made `agoMs` ago, with `leftMs` of its lease, looks like after a heartbeat. */
  const beatAt = async (agoMs, leftMs) => {
    const now = Date.now();
    await sql`update runs set claimed_at = ${now - agoMs}, lease_expires_at = ${now + leftMs} where id = ${run.runId}`;
    await worker.beat({}, creating);
    const [row] = await sql`select * from runs where id = ${run.runId}`;
    return { ...row, left: row.lease_expires_at.getTime() - now };
  };
  let row = await beatAt(300_000, 25_000);
  assert.equal(row.worker_id, worker.name);
  assert.equal(row.dispatch_attempts, 1);
  assert.ok(row.left >= 60_000, `extended, also long after the claim: ${row.left}`);
  row = await beatAt(560_000, 5_000);
  assert.ok(row.left <= 40_000, `never past the limit: ${row.left}`);

  row = await beatAt(600_001, -1);
  for (let i = 0; row.worker_id; i++) {
    assert.ok(i < 300, "it ends after the limit");
    await sleep(100);
    [row] = await sql`select * from runs where id = ${run.runId}`;
  }
  await remove(worker);
});

test("local mode: the built-in worker's settings, and no other worker", async () => {
  const server = await startOn(path.join(dataDir, "local"), LOCAL);
  const api = await localOwner(server.url);
  const { workers, organizations } = await api("/workers");
  assert.deepEqual(workers.map((worker) => worker.id), ["local"]);
  assert.equal(workers[0].settings.runtime, "local");
  assert.deepEqual(organizations, []);
  const changed = await api("/workers/local/settings", { method: "PATCH", body: { slots: 3 } });
  assert.equal(changed.settings.slots, 3);
  await api("/workers/other/settings", { method: "PATCH", body: { slots: 3 }, status: 404 });
  await apiWith(server.url, "")("/workers", { status: 401 });
  await api("/workers", { method: "POST", body: { name: "x" }, status: 404 });
  await api("/workers/other", { method: "DELETE", status: 404 });
  await api("/workers/local/organization", { method: "POST", body: { organizationId: null }, status: 404 });
  assert.equal(await server.stop(), 0);
});

test("local mode on a server's data: its external workers aren't listed", async () => {
  const directory = path.join(dataDir, "was-a-server");
  const env = { APEX_ADMIN_EMAIL: "admin@example.com", APEX_ADMIN_PASSWORD: "test-password-123" };
  const before = await startOn(directory, env);
  const signIn = await fetch(`${before.url}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: env.APEX_ADMIN_EMAIL, password: env.APEX_ADMIN_PASSWORD }),
  });
  assert.equal(signIn.status, 200);
  const api = apiWith(before.url, signIn.headers.getSetCookie()[0].split(";")[0]);
  await api("/workers", { method: "POST", body: { name: "far" }, status: 201 });
  assert.deepEqual((await api("/workers")).workers.map((worker) => worker.id), ["local", "far"]);
  assert.equal(await before.stop(), 0);

  const after = await startOn(directory, LOCAL);
  const owner = await localOwner(after.url);
  assert.deepEqual((await owner("/workers")).workers.map((worker) => worker.id), ["local"]);
  assert.equal(await after.stop(), 0);
});
