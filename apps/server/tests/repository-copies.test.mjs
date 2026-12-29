// The copies of repositories that workers keep (docs/runtimes.md §5): which a
// run gets, access for them, and which are given up. Over HTTP.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { finishRun, ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { parseWorkspaceState } from "../src/server/runner-protocol.ts";
import { parseSessionData } from "../src/server/worker-report.ts";

process.env.APEX_CLAIM_WAIT_MS = "300";
const { baseUrl } = await startTestServer({ runtime: "container" });
const { call, signUp, makeWorkspace, queueRun, send, addWorker, settings } = worldOf(baseUrl);
const DAY = 24 * 3_600_000;
const admin = await signUp({ admin: true });

async function repository(workspace, name, { open = true } = {}) {
  const id = randomUUID();
  await sql`insert into repositories (id, workspace_id, name, url, default_branch, public) values (${id}, ${workspace.id}, ${name}, ${`https://x.example/${name}`}, 'main', ${open})`;
  return id;
}
const worksOn = (sessionId, repositoryId, daysAgo = 0) =>
  sql`insert into session_repositories (session_id, repository_id, branch, base_branch, updated_at) values (${sessionId}, ${repositoryId}, 'b', 'main', ${Date.now() - daysAgo * DAY})`;

/** A workspace with a worker of its own, which keeps copies. */
async function world(on = true) {
  await sql`update runs set status = 'cancelled' where status in ('queued', 'running')`;
  const workspace = await makeWorkspace(admin);
  const worker = await addWorker(admin);
  await worker.beat({ status: ready() });
  if (on) await settings(admin, worker.name, { repositoryCopies: true });
  /** A run that is claimed now, in a session that is new unless it is given. */
  const claim = async (sessionId) => {
    const run = sessionId ? await send(workspace, sessionId) : await queueRun(workspace);
    const [claimed] = (await worker.post("/claim", { slots: 1, provider: "test", isolation: "container", engine: "docker" })).data.runs;
    assert.equal(claimed.runId, run.runId);
    return { ...claimed, sessionId: run.sessionId };
  };
  /** A session whose run is over, with what its runner said of its files. */
  const finished = async (workspaceState) => {
    const run = await claim();
    await finishRun(baseUrl, run, workspaceState && { workspace: workspaceState });
    return run.sessionId;
  };
  const item = (sessionId, more = {}) => ({ sessionId, state: "ready", engine: "docker", isolation: "container", bytes: 10, ...more });
  const given = async (copies, sessionIds, more) =>
    (await worker.beat({ sessionData: { items: sessionIds.map((id) => item(id, more)), copies: copies.map((id) => ({ id, bytes: 7 })) } })).deleteCopies ?? [];
  return { workspace, worker, claim, finished, given };
}

test("a run gets the copies of what its workspace works on and its person can read", async () => {
  const { workspace, claim, finished } = await world();
  assert.equal((await claim()).repositories, undefined, "nothing was cloned yet");
  const [first, later] = [await finished(), await finished()];
  const [used, old, hidden, unused] = [await repository(workspace, "used"), await repository(workspace, "old"), await repository(workspace, "hidden", { open: false }), await repository(workspace, "unused")];
  await worksOn(first, used);
  await worksOn(first, hidden);
  await worksOn(first, old, 31);
  assert.ok(unused);
  const other = await makeWorkspace(admin);
  const foreign = await repository(other, "foreign");
  const { sessionId } = await queueRun(other);
  await sql`update runs set status = 'cancelled' where session_id = ${sessionId}`;
  await worksOn(sessionId, foreign);

  assert.deepEqual((await claim()).repositories, [{ id: used, update: true }]);
  // The session itself still needs the one nobody worked on lately, and gets it first.
  await sql`delete from session_repositories where repository_id = ${used}`;
  await worksOn(later, used);
  assert.deepEqual((await claim(first)).repositories, [{ id: old, update: true }, { id: used, update: true }]);
});

test("turned off, a session still gets those it may borrow from, and nothing is updated", async () => {
  const { workspace, worker, claim, finished } = await world(false);
  const sessionId = await finished();
  const id = await repository(workspace, "web");
  await worksOn(sessionId, id);
  assert.equal((await claim()).repositories, undefined);
  const next = await claim(sessionId);
  assert.deepEqual(next.repositories, [{ id }]);
  await finishRun(baseUrl, next);
  await settings(admin, worker.name, { runtime: "local" });
  await worker.beat({ status: ready() });
  assert.equal((await claim(sessionId)).repositories, undefined);
});

test("changing it makes no new provider", async () => {
  const { worker } = await world(false);
  await worker.beat({ status: ready(0) });
  await settings(admin, worker.name, { repositoryCopies: true });
  // A status about the settings before still counts, or claims would stop.
  const { workspace } = await world(false);
  await sql`delete from external_workers where id <> ${worker.name}`;
  const run = await queueRun(workspace);
  assert.equal((await worker.claim())[0]?.runId, run.runId);
  await settings(admin, worker.name, { repositoryCopies: "yes" }, 400);
});

test("access to read a repository: for a run the worker has, as far as its person's goes", async () => {
  const { workspace, worker, claim } = await world();
  const [open, hidden] = [await repository(workspace, "open"), await repository(workspace, "hidden", { open: false })];
  const foreign = await repository(await makeWorkspace(admin), "foreign");
  const run = await claim();
  const ask = async (id, from = worker, runId = run.runId) => {
    const { status, data } = await from.post(`/sandboxes/${runId}/repositories/${id}/git`);
    assert.equal(status, 200, JSON.stringify(data));
    return data;
  };
  assert.deepEqual(await ask(open), { ok: true, repository: { id: open, name: "open", url: "https://x.example/open", defaultBranch: "main" }, auth: null });
  assert.match((await ask(hidden)).error, /has no git access to it/);
  for (const id of [foreign, randomUUID(), "x"]) assert.equal((await ask(id)).ok, false);
  assert.equal((await ask(open, worker, "nothing")).ok, false);
  const another = await addWorker(admin);
  await another.beat({ status: ready() });
  assert.equal((await ask(open, another)).ok, false, "not that worker's run");
  await finishRun(baseUrl, run);
  assert.equal((await ask(open)).ok, false, "it is over");
  assert.equal((await call(`/worker/sandboxes/${run.runId}/repositories/${open}/git`, { method: "POST", body: { instanceId: "x" } })).status, 401);
});

test("a copy is given up when nobody works on it and no files borrow from it", async () => {
  const { workspace, worker, finished, given } = await world();
  const id = await repository(workspace, "web");
  const gone = randomUUID();
  const borrows = await finished({ clean: true, copies: [id, gone] });
  const doesnt = await finished({ clean: true, copies: [] });
  await worksOn(borrows, id);

  assert.deepEqual(await given([id, gone], []), [gone], "one is of a repository that sessions work on");
  assert.deepEqual(await given([gone], [doesnt]), [gone]);
  assert.deepEqual(await given([gone], [borrows, doesnt]), [], "also when the repository was removed");
  assert.deepEqual(await given([gone], [borrows], { state: "compacted" }), []);
  assert.deepEqual(await given([gone], [randomUUID()]), [gone], "files of a session that was deleted go too");

  await sql`update session_repositories set updated_at = ${Date.now() - 31 * DAY} where repository_id = ${id}`;
  assert.deepEqual(await given([id], [doesnt]), [id]);
  assert.deepEqual(await given([id], [borrows]), []);
  await sql`update session_repositories set updated_at = ${Date.now()} where repository_id = ${id}`;
  assert.deepEqual(await given([id], [doesnt]), []);
  await settings(admin, worker.name, { repositoryCopies: false });
  assert.deepEqual(await given([id], [doesnt]), [id]);
  assert.deepEqual(await given([id], [borrows]), []);
});

test("in doubt all copies stay", async () => {
  const { claim, finished, given } = await world(false);
  const gone = randomUUID();
  const silent = await claim();
  assert.deepEqual(await given([gone], [silent.sessionId]), [], "its run is still going");
  await finishRun(baseUrl, silent);
  assert.deepEqual(await given([gone], [silent.sessionId]), [], "the runner didn't say");
  assert.deepEqual(await given([gone], [await finished({ clean: true })]), [], "a runner that knows nothing of copies");
  const told = await finished({ clean: true, copies: [] });
  assert.deepEqual(await given([gone], [told]), [gone]);
  assert.deepEqual(await given([gone], [told], { engine: "podman" }), [], "nothing is known of those files");
});

test("what a worker and a runner say is read as far as it can be; the page shows the sizes", async () => {
  const id = randomUUID();
  assert.deepEqual(parseSessionData({ items: [], copies: [{ id, bytes: -1 }, { id: "x" }, 5] }), { items: [], copies: [{ id }] });
  assert.deepEqual(parseSessionData({ items: [], copies: "x" }), { items: [] });
  assert.deepEqual(parseWorkspaceState({ clean: true, copies: [id] }), { clean: true, copies: [id] });
  assert.deepEqual(parseWorkspaceState({ clean: false, dirty: [{ path: "a", kind: "stash" }], copies: [] }), { clean: false, dirty: [{ path: "a", kind: "stash" }], copies: [] });
  for (const copies of ["x", ["x"], Array(201).fill(id)]) assert.deepEqual(parseWorkspaceState({ clean: true, copies }), { clean: true });

  const { worker, given } = await world();
  const listed = async () => (await call("/workers", { headers: admin.headers })).data.workers.find((w) => w.id === worker.name).sessionData;
  await given([id, randomUUID()], []);
  assert.deepEqual(await listed(), { sessions: 0, bytes: 0, copies: { count: 2, bytes: 14 } });
  await given([], []);
  assert.equal(await listed(), null);
});
