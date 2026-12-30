// External workers over HTTP, with this test as the worker processes: their
// tokens, what a token can and can't do, two workers after the same runs, and
// what removing one does to its runs.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";

import { defaultWorkerSettings } from "@apex/protocol/worker-settings";

process.env.APEX_QUEUE_CHECK_MS = "300";
process.env.APEX_CLAIM_WAIT_MS = "2000";
const { baseUrl, workerToken: builtInToken } = await startTestServer();

async function call(path, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : undefined, response };
}

async function signUp(admin = false) {
  const { data, response } = await call("/auth/register", {
    method: "POST",
    body: { email: `${randomUUID()}@example.com`, password: "test-password-123", name: "Ada" },
  });
  if (admin) await sql`update users set server_admin = true where id = ${data.user.id}`;
  return { Cookie: response.headers.getSetCookie()[0].split(";")[0] };
}

const admin = await signUp(true);
const { data: made } = await call("/workspaces", { method: "POST", body: { name: "Workers" }, headers: admin });
const base = `/workspaces/${made.workspace.slug}`;
await call(`${base}/agents`, {
  method: "POST",
  headers: admin,
  body: { name: "M", role: "manager", instructions: "x", runtimes: [{ runtime: "scripted", model: "scripted" }] },
});

async function queueRun() {
  const { data } = await call("/sessions", { method: "POST", body: { workspace: made.workspace.slug, title: "S" }, headers: admin });
  const started = await call(`/sessions/${data.session.id}/runs`, {
    method: "POST",
    body: { message: "Hello." },
    headers: admin,
  });
  assert.equal(started.status, 202);
  return { runId: started.data.run.id, sessionId: data.session.id };
}

async function addWorker(name = `w-${randomUUID()}`) {
  const { status, data } = await call("/workers", { method: "POST", body: { name }, headers: admin });
  assert.equal(status, 201, JSON.stringify(data));
  const process = (instanceId = randomUUID()) => {
    const post = (path, body) =>
      call(`/worker${path}`, {
        method: "POST",
        body: { instanceId, ...body },
        headers: { Authorization: `Bearer ${data.token}` },
      });
    return {
      claim: (slots = 1) => post("/claim", { slots, provider: "test", isolation: "container" }),
      beat: (sandboxes = [], slots = 4) =>
        post("/heartbeat", { slots, provider: "test", isolation: "container", sandboxes }),
      exited: (runId, body) => post(`/sandboxes/${runId}/exited`, { attempt: 1, stage: "run", ...body }),
      issue: (runId) => post(`/sandboxes/${runId}/issues`, { attempt: 1, kind: "note", message: "x" }),
    };
  };
  return { name, token: data.token, process };
}

const runner = (run, path = "", options = {}) =>
  call(`/runner/runs/${run.runId}${path}`, { ...options, headers: { Authorization: `Bearer ${run.token}` } });
const row = async (id) => (await sql`select * from runs where id = ${id}`)[0];
const remove = (name, headers = admin) => call(`/workers/${name}`, { method: "DELETE", headers });

test("only a server admin's browser adds a worker, and its token is stored as a hash", async () => {
  assert.equal((await call("/workers")).status, 401);
  const member = await signUp();
  assert.equal((await call("/workers", { headers: member })).status, 403);
  assert.equal((await call("/workers", { method: "POST", body: { name: "a" }, headers: member })).status, 403);
  assert.equal((await remove("a", member)).status, 403);

  const { data: key } = await call("/api-keys", { method: "POST", body: { name: "K" }, headers: admin });
  const bearer = { Authorization: `Bearer ${key.token}` };
  assert.equal((await call("/workers", { headers: bearer })).status, 200);
  assert.equal((await call("/workers", { method: "POST", body: { name: "a" }, headers: bearer })).status, 401);

  const { token } = await addWorker("Build-Box");
  const [stored] = await sql`select * from external_workers where id = 'Build-Box'`;
  assert.equal(stored.token_hash, createHash("sha256").update(token).digest("hex"));
  const { data: listed } = await call("/workers", { headers: admin });
  assert.deepEqual(listed.workers.map((worker) => worker.id), ["local", "Build-Box"]);
  assert.deepEqual(listed.workers[1], {
    id: "Build-Box",
    organization: null,
    builtIn: false,
    online: false,
    slots: null,
    revision: 0,
    active: 0,
    lastSeenAt: null,
    settings: defaultWorkerSettings("server"),
    capabilities: null,
    status: null,
    load: null,
    sessionData: null,
    version: null,
    update: null,
  });
  assert.ok(!JSON.stringify(listed).includes(token));

  for (const name of ["build-box", "local", "LOCAL"]) {
    assert.equal((await call("/workers", { method: "POST", body: { name }, headers: admin })).status, 409, name);
  }
  for (const name of ["", "..", "a/b", "a b", "x".repeat(65), 5, undefined]) {
    assert.equal((await call("/workers", { method: "POST", body: { name }, headers: admin })).status, 400, name);
  }
  assert.equal((await remove("local")).status, 400);
  assert.equal((await remove("nobody")).status, 404);
  assert.equal((await remove("Build-Box")).status, 200);
});

test("the token names the worker, whatever id the request claims", async () => {
  const worker = await addWorker();
  const heartbeat = (token) =>
    call("/worker/heartbeat", {
      method: "POST",
      headers: { ...(token && { Authorization: `Bearer ${token}` }) },
      body: { workerId: "local", instanceId: "i", provider: "test", isolation: "none", slots: 3, sandboxes: [] },
    });
  assert.equal((await heartbeat(worker.token)).status, 200);
  assert.equal((await sql`select 1 from workers where id = 'local'`).length, 0);
  assert.equal((await sql`select slots from workers where id = ${worker.name}`)[0].slots, 3);

  for (const token of [null, "wrong", `${worker.token}x`, worker.token.replace("apexw_", ""), builtInToken.slice(1)]) {
    const refused = await heartbeat(token);
    assert.equal(refused.status, 401, token);
    assert.match(refused.data.error, /token isn't valid/);
  }

  process.env.APEX_MODE = "local";
  try {
    const { authenticateWorker } = await import("../src/server/worker-token.ts");
    const request = (token) => new Request("http://x", { headers: { Authorization: `Bearer ${token}` } });
    await assert.rejects(authenticateWorker(request(worker.token)), { status: 401 });
    assert.equal((await authenticateWorker(request(builtInToken))).workerId, "local");
  } finally {
    delete process.env.APEX_MODE;
  }
  await remove(worker.name);
});

test("two workers after the same runs never get one twice", async () => {
  const workers = [await addWorker(), await addWorker()];
  const processes = workers.map((worker) => worker.process());
  const queued = new Set();
  const claimed = [];
  let done = false;
  const loops = processes.flatMap((worker, i) =>
    [1, 3, 2].map(async (slots) => {
      while (!done) {
        const { status, data } = await worker.claim(slots);
        assert.equal(status, 200);
        assert.ok(data.runs.length <= slots);
        for (const run of data.runs) claimed.push({ ...run, worker: i });
      }
    })
  );
  // Some wait in the queue, some arrive while every claim is waiting.
  await Promise.all(Array.from({ length: 30 }, async () => queued.add((await queueRun()).runId)));
  for (let i = 0; i < 10; i++) queued.add((await queueRun()).runId);
  const deadline = Date.now() + 20_000;
  while (claimed.length < queued.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  done = true;
  await Promise.all(loops);

  assert.equal(claimed.length, 40);
  assert.deepEqual(new Set(claimed.map((run) => run.runId)), queued);
  assert.ok(claimed.every((run) => run.attempt === 1));
  assert.equal(new Set(claimed.map((run) => run.worker)).size, 2, "both workers got some");
  for (const run of claimed) assert.equal((await row(run.runId)).worker_id, workers[run.worker].name);
  for (const { name } of workers) await remove(name);
  await sql`update runs set status = 'cancelled' where status in ('queued', 'running')`;
});

test("a worker can't touch another worker's run", async () => {
  const [mine, other] = [await addWorker(), await addWorker()];
  const [a, b] = [mine.process(), other.process()];
  await queueRun();
  const [run] = (await a.claim()).data.runs;
  await runner(run);
  await b.beat();

  const beat = await b.beat([{ runId: run.runId, attempt: 1, state: "running", sandboxId: "stolen" }]);
  assert.deepEqual(beat.data.destroy, [{ runId: run.runId, attempt: 1 }]);
  assert.equal((await b.exited(run.runId, { reason: "forged" })).status, 204);
  assert.equal((await b.issue(run.runId)).status, 204);
  const after = await row(run.runId);
  assert.deepEqual([after.status, after.worker_id, after.sandbox_id], ["queued", mine.name, null]);
  assert.equal((await sql`select 1 from run_issues where run_id = ${run.runId}`).length, 0);
  // The worker's token is no run token, and opens nothing else.
  assert.equal((await runner({ runId: run.runId, token: other.token })).status, 404);
  assert.equal((await call("/overview", { headers: { Authorization: `Bearer ${other.token}` } })).status, 401);

  assert.equal((await a.issue(run.runId)).status, 204);
  assert.equal((await sql`select 1 from run_issues where run_id = ${run.runId}`).length, 1);
  await remove(mine.name);
  await remove(other.name);
});

test("removing a worker revokes its token at once and settles its runs", async () => {
  const worker = await addWorker();
  const process = worker.process();
  const [working, claimed] = [await queueRun(), await queueRun()];
  const runs = (await process.claim(2)).data.runs;
  assert.equal(runs.length, 2);
  await runner(runs.find((run) => run.runId === working.runId));
  // It waits for more when it is removed: the claim ends with the refusal.
  const waiting = process.claim(1);
  await new Promise((resolve) => setTimeout(resolve, 200));

  const removed = await remove(worker.name);
  assert.deepEqual(removed.data, { failed: 1, requeued: 1 });
  assert.equal((await waiting).status, 401);
  for (const refused of [process.beat(), process.claim(), process.exited(working.runId), process.issue(working.runId)]) {
    assert.equal((await refused).status, 401);
  }
  assert.equal((await sql`select 1 from workers where id = ${worker.name}`).length, 0);

  const failed = await row(working.runId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, `The worker "${worker.name}" was removed while this run was working.`);
  const events = await runner(runs.find((run) => run.runId === working.runId), "/events", {
    method: "POST",
    body: { events: [{ type: "heartbeat", seq: 1 }] },
  });
  assert.equal(events.data.status, "closed", "its runner hears that the run is over");

  const requeued = await row(claimed.runId);
  assert.deepEqual([requeued.status, requeued.worker_id, requeued.dispatch_attempts], ["queued", null, 0]);
  assert.equal((await runner(runs.find((run) => run.runId === claimed.runId))).status, 404);

  // The name is free again, and the old token stays refused.
  const again = await addWorker(worker.name);
  assert.equal((await process.beat()).status, 401);
  assert.equal((await again.process().claim()).data.runs[0].runId, claimed.runId);
  await remove(worker.name);
  await sql`update runs set status = 'cancelled' where status = 'queued'`;
});

test("a claim that waits when another process takes over gets no run", async () => {
  const worker = await addWorker();
  const [old, next] = [worker.process(), worker.process()];
  await old.beat();
  const waiting = old.claim();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await next.beat()).status, 200);
  const { runId } = await queueRun();
  assert.equal((await waiting).status, 409);
  assert.equal((await old.beat()).status, 409);
  assert.equal((await next.claim()).data.runs[0].runId, runId);
  await remove(worker.name);
  await sql`update runs set status = 'cancelled' where status = 'queued'`;
});

test("the queue notice counts every online worker's slots", async () => {
  const [a, b] = [await addWorker(), await addWorker()];
  const { runId, sessionId } = await queueRun();
  const notice = async (pattern) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [session] = await sql`select active_run from sessions where id = ${sessionId}`;
      if (pattern.test(session.active_run?.waiting ?? "")) return;
      if (Date.now() > deadline) assert.fail(`The notice is: ${session.active_run?.waiting}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await notice(/^No worker is running\. This run is queued and starts as soon as one is up\.$/);
  await a.process().beat([], 2);
  await b.process().beat([], 3);
  await notice(/^Waiting for a worker to pick it up\.$/);
  await sql`update workers set active = slots where id = ${a.name}`;
  await notice(/^Waiting for a worker/);
  await sql`update workers set active = slots`;
  await notice(/^All 5 worker slots are in use\. This run is queued/);
  assert.equal((await row(runId)).status, "queued");
});
