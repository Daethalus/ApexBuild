// Workspaces' own images (docs/runtimes.md §4): who chooses them, what workers
// are told, which of them may take a run, the switch to a new version, the build
// log and the git access for a build.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

process.env.APEX_QUEUE_CHECK_MS = "200";
process.env.APEX_CLAIM_WAIT_MS = "300";
const { baseUrl } = await startTestServer({ runtime: "container" });
const { call, signUp, makeWorkspace, queueRun, notice, addWorker, settings } = worldOf(baseUrl);
const { encryptSecret } = await import("../src/server/secrets.ts");
const { planWorkerImages } = await import("../src/server/worker-images.ts");
const { sweepScheduledRebuilds } = await import("../src/server/workspace-images-store.ts");
const admin = await signUp({ admin: true });

/** Each test has its own workers, images and queue. */
beforeEach(async () => {
  await sql`update runs set status = 'cancelled' where status = 'queued'`;
  await sql`delete from workspace_images`;
  const { data } = await call("/workers", { headers: admin.headers, status: 200 });
  for (const { id, builtIn } of data.workers) {
    if (!builtIn) await call(`/workers/${id}`, { method: "DELETE", headers: admin.headers, status: 200 });
  }
});

const imageOf = async (workspace, user = workspace.user) =>
  (await call(`${workspace.base}/image`, { headers: user.headers, status: 200 })).data;
const save = async (workspace, body, { user = workspace.user, status = 200 } = {}) =>
  (await call(`${workspace.base}/image`, { method: "PUT", body, headers: user.headers, status })).data;
const rebuild = async (workspace, { user = workspace.user, status = 200 } = {}) =>
  (await call(`${workspace.base}/image/rebuild`, { method: "POST", headers: user.headers, status })).data;
const plan = async (workspace, schedule, { user = workspace.user, status = 200 } = {}) =>
  (await call(`${workspace.base}/image/schedule`, { method: "PUT", body: { schedule }, headers: user.headers, status })).data;
const nightly = { time: "03:00", days: [0, 1, 2, 3, 4, 5, 6], timeZone: "Europe/Berlin" };
const node = { kind: "registry", image: "node:24" };
const wantedBy = async (worker, images) => (await worker.beat({ status: ready(), ...(images && { images }) })).images;

async function join(workspace, user, role = "member") {
  await call(`/organizations/${workspace.organizationId}/members`, {
    method: "POST",
    body: { userId: user.id, role },
    headers: workspace.user.headers,
    status: 201,
  });
}

/** A private repository that `user` can read with a token of theirs. */
async function addRepository(workspace, user, name = "app") {
  const [repositoryId, credentialId] = [randomUUID(), randomUUID()];
  const token = `ghp_${randomUUID()}`;
  await sql`insert into repositories (id, workspace_id, name, url, default_branch)
    values (${repositoryId}, ${workspace.id}, ${name}, ${`https://git.example.com/acme/${name}`}, 'main')`;
  await sql`insert into git_credentials (id, user_id, name, host, username, token_ciphertext, token_hint)
    values (${credentialId}, ${user.id}, ${name}, 'git.example.com', 'git', ${encryptSecret(token, `git_credentials:${credentialId}`)}, 'x')`;
  await sql`insert into repository_access (repository_id, user_id, credential_id)
    values (${repositoryId}, ${user.id}, ${credentialId})`;
  return { id: repositoryId, credentialId, token };
}
const dockerfile = { kind: "dockerfile", repository: "app", dockerfile: "Dockerfile", context: ".", branch: null };

test("members read the workspace's image, its admins choose it", async () => {
  const workspace = await makeWorkspace(await signUp());
  assert.deepEqual(await imageOf(workspace), {
    source: { kind: "default" },
    id: null,
    updatedAt: null,
    schedule: null,
    nextRebuildAt: null,
    workers: [],
  });
  const saved = await save(workspace, { kind: "registry", image: "  ghcr.io/acme/agents:3 " });
  assert.match(saved.id, /^img_[a-z0-9]{20}$/);
  assert.deepEqual(saved.source, { kind: "registry", image: "ghcr.io/acme/agents:3" });
  assert.ok(saved.updatedAt);

  const member = await signUp();
  for (const [path, method] of [["/image", "GET"], ["/image", "PUT"], ["/image/rebuild", "POST"], ["/image/schedule", "PUT"], ["/image/log?worker=x", "GET"]]) {
    const body = method === "PUT" ? node : undefined;
    const outside = await call(`${workspace.base}${path}`, { method, body, headers: member.headers });
    assert.equal(outside.status, 404, `${method} ${path} from outside`);
    assert.equal((await call(`${workspace.base}${path}`, { method, body })).status, 401);
  }
  await join(workspace, member);
  assert.deepEqual(await imageOf(workspace, member), await imageOf(workspace));
  await save(workspace, node, { user: member, status: 403 });
  await rebuild(workspace, { user: member, status: 403 });
  assert.equal((await imageOf(workspace)).id, saved.id);

  const again = await rebuild(workspace);
  assert.notEqual(again.id, saved.id);
  assert.deepEqual(again.source, saved.source);
  assert.equal((await save(workspace, { kind: "default" })).id, null);
  assert.equal(
    (await rebuild(workspace, { status: 409 })).error,
    "The workspace uses the default image, so there is nothing to rebuild."
  );
});

test("what can't be an image is refused", async () => {
  const workspace = await makeWorkspace(await signUp());
  await addRepository(workspace, workspace.user);
  const bad = [
    [null, /object/],
    [{ kind: "x" }, /default, registry or dockerfile/],
    [{ kind: "default", image: "x" }, /no "image"/],
    [{ kind: "registry" }, /valid image name/],
    [{ kind: "registry", image: "--privileged" }, /valid image name/],
    [{ kind: "registry", image: "a b" }, /valid image name/],
    [{ ...dockerfile, repository: "other" }, /no repository named "other"/],
    [{ ...dockerfile, repository: 5 }, /Choose/],
    [{ ...dockerfile, dockerfile: "" }, /Dockerfile's path is missing/],
    [{ ...dockerfile, dockerfile: "/etc/passwd" }, /inside the repository/],
    [{ ...dockerfile, dockerfile: "a/../../b" }, /inside the repository/],
    [{ ...dockerfile, dockerfile: "./-f" }, /dash/],
    [{ ...dockerfile, dockerfile: "." }, /name a file/],
    [{ ...dockerfile, dockerfile: "a\nb" }, /control/],
    [{ ...dockerfile, dockerfile: "x".repeat(256) }, /255/],
    [{ ...dockerfile, context: ".." }, /The folder must be a path inside/],
    [{ ...dockerfile, context: "-x" }, /dash/],
    [{ ...dockerfile, branch: "a..b" }, /branch name/],
    [{ ...dockerfile, branch: "--upload-pack=x" }, /branch name/],
    [{ ...dockerfile, tag: "x" }, /no "tag"/],
  ];
  for (const [body, message] of bad) {
    assert.match((await save(workspace, body, { status: 400 })).error, message, JSON.stringify(body));
  }
  assert.equal((await imageOf(workspace)).id, null);
  const saved = await save(workspace, { ...dockerfile, dockerfile: "./docker//Dockerfile", context: "docker/", branch: "dev" });
  assert.deepEqual(saved.source, { ...dockerfile, dockerfile: "docker/Dockerfile", context: "docker", branch: "dev" });
});

test("a schedule is an admin's to set, checked, and starts nothing by itself", async () => {
  const workspace = await makeWorkspace(await signUp());
  assert.match((await plan(workspace, nightly, { status: 409 })).error, /default image/);
  const { id, updatedAt } = await save(workspace, node);
  const member = await signUp();
  await join(workspace, member);
  await plan(workspace, nightly, { user: member, status: 403 });
  for (const [schedule, message] of [
    [undefined, /object, or null/],
    ["03:00", /object, or null/],
    [[], /object, or null/],
    [{ ...nightly, cron: "* * * * *" }, /no "cron"/],
    [{ ...nightly, time: "24:00" }, /like 03:00/],
    [{ ...nightly, time: "3:00" }, /like 03:00/],
    [{ ...nightly, time: 3 }, /like 03:00/],
    [{ ...nightly, days: [] }, /at least one day/],
    [{ ...nightly, days: [7] }, /0 for Sunday/],
    [{ ...nightly, days: ["1"] }, /0 for Sunday/],
    [{ ...nightly, days: "1" }, /0 for Sunday/],
    [{ ...nightly, timeZone: "" }, /missing/],
    [{ ...nightly, timeZone: "Mars/Olympus" }, /doesn't know this time zone/],
  ]) {
    assert.match((await plan(workspace, schedule, { status: 400 })).error, message, JSON.stringify(schedule));
  }
  assert.equal((await imageOf(workspace)).schedule, null);

  const planned = await plan(workspace, { ...nightly, days: [5, 1, 5] });
  assert.deepEqual(planned.schedule, { ...nightly, days: [1, 5] });
  assert.ok(Date.parse(planned.nextRebuildAt) > Date.now());
  assert.deepEqual([planned.id, planned.updatedAt], [id, updatedAt], "the image stays as it is");
  await sweepScheduledRebuilds();
  assert.equal((await imageOf(workspace, member)).id, id, "not due yet");

  // The default image has nothing to rebuild; the schedule is there again with the next image.
  const none = await save(workspace, { kind: "default" });
  assert.deepEqual([none.nextRebuildAt, none.schedule], [null, planned.schedule]);
  const again = await save(workspace, node);
  assert.ok(Date.parse(again.nextRebuildAt) > Date.now());
  const off = await plan(workspace, null);
  assert.deepEqual([off.schedule, off.nextRebuildAt, off.id], [null, null, again.id]);
});

test("a scheduled rebuild: once when it is due, from scratch, and runs use the image before it meanwhile", async () => {
  const workspace = await makeWorkspace(await signUp());
  const other = await makeWorkspace(await signUp());
  await addRepository(workspace, workspace.user);
  const worker = await addWorker(admin);
  const first = await save(workspace, dockerfile);
  const others = await save(other, node);
  await plan(workspace, nightly);
  await plan(other, nightly);
  await wantedBy(worker, [{ id: first.id, state: "ready" }, { id: others.id, state: "ready" }]);

  // Several nights passed with the server off.
  await sql`update workspace_images set next_rebuild_at = ${Date.now() - 3 * 24 * 60 * 60_000} where workspace_id = ${workspace.id}`;
  await Promise.all([sweepScheduledRebuilds(), sweepScheduledRebuilds()]);
  const rebuilt = await imageOf(workspace);
  assert.notEqual(rebuilt.id, first.id);
  assert.ok(Date.parse(rebuilt.nextRebuildAt) > Date.now());
  await sweepScheduledRebuilds();
  assert.equal((await imageOf(workspace)).id, rebuilt.id);
  assert.equal((await imageOf(other)).id, others.id);

  const wanted = await wantedBy(worker, [{ id: first.id, state: "ready" }, { id: others.id, state: "ready" }]);
  assert.deepEqual(wanted.filter((image) => image.id !== others.id), [
    { id: rebuilt.id, source: dockerfile, fresh: true },
    { id: first.id, source: dockerfile, previous: true },
  ]);
  const run = await queueRun(workspace);
  const [claimed] = await worker.claim();
  assert.deepEqual([claimed.runId, claimed.imageId], [run.runId, first.id]);

  // By hand it is the cache's again.
  const { id } = await rebuild(workspace);
  assert.deepEqual((await wantedBy(worker)).find((image) => image.id === id), { id, source: dockerfile });
});

test("a run waits for its workspace's image and goes to a worker that has it", async () => {
  const workspace = await makeWorkspace(await signUp());
  const plain = await makeWorkspace(await signUp());
  const [a, b] = [await addWorker(admin), await addWorker(admin)];
  const { id } = await save(workspace, node);
  assert.deepEqual(await wantedBy(a), [{ id, source: node }]);
  await b.beat({ status: ready() });
  assert.deepEqual((await imageOf(workspace)).workers.map(({ workerId, state }) => [workerId, state]).sort(),
    [[a.name, "queued"], [b.name, "queued"]].sort());

  const run = await queueRun(workspace);
  const other = await queueRun(plain);
  const [first, ...more] = await a.claim();
  assert.equal(first.runId, other.runId, "a workspace with the default image doesn't wait");
  assert.ok(!("imageId" in first));
  assert.deepEqual(more, []);
  assert.match(await notice(workspace, run, /image/), /^The workspace's image is waiting to be pulled\./);

  await a.beat({ status: ready(), images: [{ id, state: "preparing" }] });
  assert.equal(await notice(workspace, run, /being/), "The workspace's image is being pulled. This run is queued and starts when that is done.");
  await a.beat({ status: ready(), images: [{ id, state: "failed", error: "manifest unknown" }] });
  await b.beat({ status: ready(), images: [{ id, state: "failed", error: "manifest unknown." }] });
  assert.equal(
    await notice(workspace, run, /couldn't/),
    "The workspace's image couldn't be pulled: manifest unknown. This run is queued and starts once the image is ready. A workspace admin can change or rebuild it in Workspace → Image."
  );
  assert.equal((await imageOf(workspace)).workers.find((w) => w.workerId === a.name).error, "manifest unknown");

  // A claim that waits wakes with the heartbeat that has it.
  const claim = b.claim();
  await sleep(50);
  await b.beat({ status: ready(), images: [{ id, state: "ready", sizeBytes: 5 }] });
  const [claimed] = await claim;
  assert.equal(claimed.runId, run.runId);
  assert.equal(claimed.imageId, id);
  const state = (await imageOf(workspace)).workers.find((w) => w.workerId === b.name);
  assert.deepEqual([state.state, state.error, state.sizeBytes], ["ready", null, 5]);
  await settings(admin, a.name, { enabled: false });
  await settings(admin, b.name, { runtime: "local" });
  assert.deepEqual((await imageOf(workspace)).workers, [], "neither takes this workspace's runs");
});

test("a new version takes over once it is ready; runs use the last one until then", async () => {
  const workspace = await makeWorkspace(await signUp());
  const worker = await addWorker(admin);
  const claimOne = async () => {
    const run = await queueRun(workspace);
    const [claimed] = await worker.claim();
    assert.equal(claimed?.runId, run.runId);
    return claimed.imageId;
  };
  const one = (await save(workspace, node)).id;
  await wantedBy(worker, [{ id: one, state: "ready" }]);
  assert.equal(await claimOne(), one);

  const bun = { kind: "registry", image: "oven/bun:1" };
  const two = (await save(workspace, bun)).id;
  const both = [{ id: two, source: bun }, { id: one, source: node, previous: true }];
  assert.deepEqual(await wantedBy(worker, [{ id: one, state: "ready" }]), both);
  assert.equal(await claimOne(), one);
  // Never ready: the next version falls back on the one before it.
  await wantedBy(worker, [{ id: one, state: "ready" }, { id: two, state: "failed", error: "x" }]);
  const three = (await rebuild(workspace)).id;
  assert.deepEqual(await wantedBy(worker, [{ id: one, state: "ready" }, { id: two, state: "failed" }]), [
    { id: three, source: bun },
    { id: one, source: node, previous: true },
  ]);
  // Starting again, it has nothing to say about its images yet: that must not lose them.
  const restarted = worker.process();
  const preparing = await restarted.beat({ status: { revision: 0, state: "preparing" } });
  assert.deepEqual(preparing.images.map((image) => image.id), [three, one]);
  worker.beat = restarted.beat;
  worker.claim = restarted.claim;

  const last = await wantedBy(worker, [{ id: one, state: "ready" }, { id: three, state: "ready" }]);
  assert.deepEqual(last, [{ id: three, source: bun }]);
  assert.equal(await claimOne(), three);
  // It still lists the old one while a run uses it.
  assert.deepEqual(await wantedBy(worker, [{ id: one, state: "ready" }, { id: three, state: "ready" }]), last);
  assert.equal((await sql`select * from worker_images where worker_id = ${worker.name}`).length, 1);

  await save(workspace, { kind: "default" });
  assert.equal(await claimOne(), undefined, "the default counts at once");
  assert.deepEqual(await wantedBy(worker, [{ id: three, state: "ready" }]), []);
  assert.equal((await sql`select * from worker_images where worker_id = ${worker.name}`).length, 0);
});

test("what an earlier process had, or a worker without containers, starts no run with an image", async () => {
  const workspace = await makeWorkspace(await signUp());
  const worker = await addWorker(admin);
  const { id } = await save(workspace, node);
  await wantedBy(worker, [{ id, state: "ready" }]);
  const run = await queueRun(workspace);
  const next = worker.process();
  await next.beat();
  assert.deepEqual(await next.claim(), [], "it hasn't said that it still has it");

  await settings(admin, worker.name, { runtime: "local" });
  await next.beat({ status: ready() });
  assert.deepEqual(await next.claim(), []);
  assert.match(await notice(workspace, run, /containers/), /no worker online runs agents in containers/);
});

test("a worker hears only of the workspaces it serves", async () => {
  const workspace = await makeWorkspace(await signUp());
  await addRepository(workspace, workspace.user);
  const theirs = await makeWorkspace(await signUp());
  const worker = await addWorker(admin, { organizationId: theirs.organizationId });
  const own = await addWorker(admin, { organizationId: workspace.organizationId });
  const { id } = await save(workspace, dockerfile);
  assert.deepEqual(await wantedBy(worker, [{ id, state: "ready" }]), []);
  assert.deepEqual((await wantedBy(own)).map((image) => image.id), [id]);
  assert.deepEqual((await imageOf(workspace)).workers.map((w) => w.workerId), [own.name]);

  const refused = await worker.post(`/images/${id}/git`);
  assert.equal(refused.status, 200);
  assert.deepEqual(refused.data, { ok: false, error: "The workspace has chosen another image since." });
  assert.equal((await worker.post(`/images/${id}/log`, { seq: 1, text: "x" })).status, 204);
  assert.equal((await sql`select * from worker_images where image_id = ${id}`).length, 0);
});

test("a build reads its repository on behalf of the person who saved it", async () => {
  const owner = await signUp();
  const workspace = await makeWorkspace(owner);
  const second = await signUp({ name: "Grace" });
  await join(workspace, second, "admin");
  const { id: repositoryId, credentialId, token } = await addRepository(workspace, second);
  const worker = await addWorker(admin, { organizationId: workspace.organizationId });
  assert.match((await save(workspace, dockerfile, { status: 403 })).error, /^You have no git access to app\./);

  const { id } = await save(workspace, dockerfile, { user: second });
  await wantedBy(worker);
  const git = async () => (await worker.post(`/images/${id}/git`)).data;
  assert.deepEqual(await git(), {
    ok: true,
    repository: { id: repositoryId, name: "app", url: "https://git.example.com/acme/app", defaultBranch: "main" },
    auth: { username: "git", token },
  });
  assert.equal((await call(`/worker/images/${id}/git`, { method: "POST", body: { instanceId: "x" } })).status, 401);
  assert.equal((await worker.process().post(`/images/${id}/git`)).status, 409, "not the current process");

  // The repository is known to the image by its id, so a new name changes nothing.
  await call(`${workspace.base}/repositories/${repositoryId}`, { method: "PATCH", body: { name: "web" }, headers: owner.headers, status: 200 });
  assert.equal((await imageOf(workspace)).source.repository, "web");
  assert.equal((await wantedBy(worker))[0].source.repository, "web");
  assert.equal((await git()).repository.name, "web");

  const again = "A workspace admin who can read it has to save the image again in Workspace → Image.";
  await sql`delete from git_credentials where id = ${credentialId}`;
  assert.deepEqual(await git(), { ok: false, error: `Grace saved this image but has no git access to web any more. ${again}` });
  await call(`/organizations/${workspace.organizationId}/members/${second.id}`, { method: "DELETE", headers: owner.headers });
  assert.deepEqual(await git(), {
    ok: false,
    error: `Grace saved this image but is no longer in the workspace, so web can't be read. ${again}`,
  });
  await sql`delete from users where id = ${second.id}`;
  assert.deepEqual(await git(), {
    ok: false,
    error: `The account that saved this image was deleted, and with it the access to web. ${again}`,
  });
});

test("a repository in use can't be removed, and a workspace goes with its image", async () => {
  const workspace = await makeWorkspace(await signUp());
  const repository = await addRepository(workspace, workspace.user);
  const worker = await addWorker(admin, { organizationId: workspace.organizationId });
  const { id } = await save(workspace, dockerfile);
  await wantedBy(worker, [{ id, state: "ready" }]);
  await worker.post(`/images/${id}/log`, { seq: 1, text: "Built." });
  const remove = (status) =>
    call(`${workspace.base}/repositories/${repository.id}`, { method: "DELETE", headers: workspace.user.headers, status });
  assert.equal(
    (await remove(409)).data.error,
    "The workspace's image is built from this repository. Choose another image in Workspace → Image first."
  );
  await save(workspace, node);
  await remove(204);

  const other = await addRepository(workspace, workspace.user, "other");
  const last = await save(workspace, { ...dockerfile, repository: "other" });
  await wantedBy(worker, [{ id: last.id, state: "ready" }]);
  await worker.post(`/images/${last.id}/log`, { seq: 1, text: "Built." });
  await sql`delete from agents where workspace_id = ${workspace.id}`;
  await sql`delete from workspaces where id = ${workspace.id}`;
  assert.equal((await sql`select * from repositories where id = ${other.id}`).length, 0);
  assert.equal((await sql`select * from workspace_images`).length, 0);
  assert.equal((await sql`select * from worker_images`).length, 0);
  assert.equal((await sql`select * from worker_image_logs`).length, 0);
  assert.deepEqual(await wantedBy(worker, [{ id: last.id, state: "ready" }]), []);
});

test("the build log: in order, once, its end alone, and new with each build", async () => {
  const workspace = await makeWorkspace(await signUp());
  const worker = await addWorker(admin, { organizationId: workspace.organizationId });
  const { id } = await save(workspace, node);
  await wantedBy(worker);
  const send = async (seq, text, status = 204) => assert.equal((await worker.post(`/images/${id}/log`, { seq, text })).status, status);
  const log = async (name = worker.name) =>
    (await call(`${workspace.base}/image/log?worker=${name}`, { headers: workspace.user.headers, status: 200 })).data.log;
  assert.equal(await log(), "");
  await send(1, "one\n");
  await send(2, "two\n");
  await send(2, "two\n");
  await send(3, "three\n");
  assert.equal(await log(), "one\ntwo\nthree\n");
  assert.equal((await imageOf(workspace)).workers[0].state, "preparing", "known before the heartbeat says so");
  await send(1, "again\n");
  assert.equal(await log(), "again\n");
  await send(2, "x".repeat(300_000));
  await send(3, "end");
  const long = await log();
  assert.equal(long.length, 256 * 1024);
  assert.ok(long.endsWith("xend"));
  for (const body of [{ seq: 0, text: "x" }, { seq: 1 }, { text: "x" }]) {
    assert.equal((await worker.post(`/images/${id}/log`, body)).status, 400);
  }
  assert.equal(await log("nobody"), "");
  await call(`${workspace.base}/image/log`, { headers: workspace.user.headers, status: 400 });
  await rebuild(workspace);
  assert.equal(await log(), "", "a new version starts without one");
});

test("a heartbeat that says nothing new about images writes nothing", () => {
  const at = new Date();
  const image = { id: "a", workspaceId: "w", chosenAt: at, source: node };
  const row = {
    imageId: "a", workerId: "x", workspaceId: "w", source: node, chosenAt: at, updatedAt: at,
    state: "ready", error: null, commit: "abcdef0", sizeBytes: 7,
  };
  const plan = (report) => planWorkerImages([image], [row], report);
  assert.deepEqual(plan([{ id: "a", state: "ready", commit: "abcdef0", sizeBytes: 7 }]), {
    save: [],
    drop: [],
    wanted: [{ id: "a", source: node }],
  });
  assert.deepEqual(plan(null).drop, []);
  assert.equal(plan([{ id: "a", state: "ready", commit: "abcdef1", sizeBytes: 7 }]).save.length, 1);
  assert.deepEqual(plan([]).drop, ["a"], "deleted on the worker");
});
