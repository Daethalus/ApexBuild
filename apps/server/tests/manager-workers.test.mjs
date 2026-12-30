// The workers a manager sees (`list_workers`) and gives its subagents to (the
// `worker` of `spawn_subagents` and `retry_subagent`; docs/architecture.md
// §5.6). Over HTTP, with this test as the worker processes and the runners.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { finishRun, ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

process.env.APEX_QUEUE_CHECK_MS = "200";
process.env.APEX_CLAIM_WAIT_MS = "600";
process.env.APEX_BETWEEN_CLAIMS_MS = "100";
const { baseUrl } = await startTestServer();
const { call, signUp, makeWorkspace, queueRun, notice, addWorker, settings } = worldOf(baseUrl);

const admin = await signUp({ admin: true });
const GB = 1024 ** 3;

const added = [];
/** A worker that is online. `patch`: its settings, `report`: what its heartbeats say. */
async function worker(patch = {}, report = {}, options) {
  const made = await addWorker(admin, options);
  added.push(made.name);
  if (Object.keys(patch).length) await settings(admin, made.name, patch);
  await made.beat({ status: ready(), ...report });
  return made;
}

afterEach(async () => {
  await sql`update runs set status = 'cancelled' where status in ('queued', 'running')`;
  for (const name of added.splice(0)) await call(`/workers/${name}`, { method: "DELETE", headers: admin.headers });
});

/** A workspace whose manager runs on a worker of its own, and can call its tools. */
async function managed() {
  const workspace = await makeWorkspace(admin);
  await call(`${workspace.base}/agents`, {
    method: "POST",
    headers: admin.headers,
    body: { name: "Helper", role: "worker", instructions: "x", runtimes: [{ runtime: "scripted", model: "scripted" }] },
    status: 201,
  });
  const { sessionId } = await queueRun(workspace);
  const home = await worker();
  const [run] = await home.claim(1);
  /** The tool's answer: parsed, or the text of an error. */
  const tool = async (name, input = {}, from = run) => {
    const response = await fetch(`${baseUrl}/api/runner/runs/${from.runId}/tools/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${from.token}` },
      body: JSON.stringify({ callId: randomUUID(), input }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const { content, isError } = JSON.parse(text);
    return isError ? { error: content } : JSON.parse(content);
  };
  const spawn = (...workers) =>
    tool("spawn_subagents", {
      subagents: workers.map((worker, i) => ({ agent: "Helper", title: `Part ${i + 1}`, prompt: "Do it.", ...(worker && { worker }) })),
    });
  return { workspace, sessionId, home, run, tool, spawn };
}

const runOf = async (subagent) => (await sql`select run_id from subagents where id = ${subagent.id}`)[0].run_id;
const idsOf = (runs) => runs.map((run) => run.runId);
const goOffline = (who) => sql`update workers set last_seen_at = ${new Date(Date.now() - 3_600_000)} where id = ${who.name}`;

test("a manager sees the workers there for its workspace, the one that goes first at the top", async () => {
  const { workspace, home, tool } = await managed();
  const stranger = await makeWorkspace(await signUp());
  const foreign = await worker({}, {}, { organizationId: stranger.organizationId });
  const big = await worker(
    { gpu: true, priority: 10, memoryMib: 8192, cpus: 4 },
    {
      slots: 3,
      capabilities: {
        platform: "linux",
        arch: "x64",
        docker: { available: true, detail: "29.1.3" },
        podman: { available: false },
        sandbox: { available: false },
        gpu: { available: true, detail: "NVIDIA GeForce RTX 3090" },
      },
      load: { cpuPercent: 12.4, memory: { usedBytes: 16 * GB, totalBytes: 64 * GB }, gpuPercents: [35] },
    }
  );
  // It runs one session of this workspace, and one of another.
  await queueRun(workspace);
  await queueRun(stranger);
  assert.equal((await big.claim(2)).length, 2);
  await queueRun(workspace);

  const listed = await tool("list_workers");
  assert.deepEqual(listed.workspace, { sessionsRunning: 2, sessionsWaiting: 1 });
  assert.deepEqual(listed.workers.map(({ name }) => name), [big.name, home.name]);
  assert.ok(!JSON.stringify(listed).includes(foreign.name));
  assert.deepEqual(listed.workers[0], {
    name: big.name,
    available: true,
    priority: 10,
    sessions: { running: 2, inThisWorkspace: 1, max: 3, free: 1 },
    runsIn: "container",
    system: "linux x64",
    gpu: { usable: true, name: "NVIDIA GeForce RTX 3090", usedPercent: [35] },
    memory: { totalGb: 64, freeGb: 48, perSessionGb: 8 },
    cpu: { usedPercent: 12, perSession: 4 },
  });
  assert.deepEqual(listed.workers[1], {
    name: home.name,
    available: true,
    runsYou: true,
    priority: 0,
    sessions: { running: 1, inThisWorkspace: 1, max: 4, free: 3 },
    runsIn: "container",
    gpu: { usable: false },
    memory: { perSessionGb: null },
    cpu: { perSession: null },
  });

  // Only the ones the workspace chose.
  await call(workspace.base, { method: "PATCH", body: { workers: [home.name] }, headers: admin.headers, status: 200 });
  assert.deepEqual((await tool("list_workers")).workers.map(({ name }) => name), [home.name]);
});

test("it sees why a worker can't take a run, and a GPU that agents don't get", async () => {
  const { tool } = await managed();
  const gpu = { available: true, detail: "RTX" };
  const none = { available: false };
  const capabilities = { platform: "linux", arch: "x64", docker: { available: true }, podman: none, sandbox: none, gpu };
  const off = await worker({ enabled: false }, { capabilities });
  const broken = await worker({}, { status: { revision: 1_000, state: "problem", message: "Docker doesn't answer" } });
  const busy = await worker({}, { status: { revision: 1_000, state: "preparing", message: "Getting containers ready." } });
  const away = await worker({}, { load: { cpuPercent: 90 } });
  await goOffline(away);
  const vm = await worker({ sandbox: true });

  const { workers } = await tool("list_workers");
  const by = ({ name }) => workers.find((one) => one.name === name);
  assert.deepEqual([off, broken, busy, away].map((one) => [by(one).available, by(one).why]), [
    [false, "It is turned off."],
    [false, "It has a problem: Docker doesn't answer."],
    [false, "It is getting ready: Getting containers ready."],
    [false, "It is offline."],
  ]);
  assert.equal(by(off).gpu.usable, false);
  assert.match(by(off).gpu.note, /settings don't give it to agents/);
  // What an offline worker last said isn't true any more.
  assert.equal(by(away).cpu.usedPercent, undefined);
  // A sandbox without a limit has a size all the same.
  assert.deepEqual([by(vm).runsIn, by(vm).memory.perSessionGb, by(vm).cpu.perSession], ["vm", 4, 2]);
});

test("a subagent runs only on the worker chosen for it, whatever the priorities", async () => {
  const { spawn, tool } = await managed();
  const [low, high] = [await worker({ priority: -10 }), await worker({ priority: 50 })];
  const { subagents } = await spawn(low.name.toUpperCase(), undefined, "any");
  assert.deepEqual(subagents.map(({ worker }) => worker), [low.name, undefined, undefined]);
  const [placed, free, any] = await Promise.all(subagents.map(runOf));

  assert.deepEqual(idsOf(await high.claim()).sort(), [free, any].sort());
  assert.deepEqual(await high.claim(), []);
  assert.deepEqual(idsOf(await low.claim()), [placed]);

  const { subagents: listed } = await tool("list_subagents");
  assert.deepEqual(listed.map(({ worker }) => worker), [low.name, high.name, high.name]);
  assert.equal((await tool("get_subagent", { id: subagents[0].id })).worker, low.name);
});

test("a waiting worker with a higher priority doesn't hold back a subagent it can't take", async () => {
  const { spawn } = await managed();
  const [low, high] = [await worker({ priority: 0 }), await worker({ priority: 50 })];
  const claims = [low.claim(1), high.claim(1)];
  await sleep(100);
  const { subagents } = await spawn(low.name);
  assert.deepEqual(idsOf(await claims[0]), [await runOf(subagents[0])]);
  assert.deepEqual(await claims[1], []);
});

test("a choice that can't work is refused, and nothing of the batch starts", async () => {
  const { sessionId, home, spawn } = await managed();
  const stranger = await makeWorkspace(await signUp());
  const foreign = await worker({}, {}, { organizationId: stranger.organizationId });
  const off = await worker({ enabled: false });
  const away = await worker();
  await goOffline(away);
  const local = await worker({ runtime: "local" });

  const refused = async (who, pattern) => {
    const { error } = await spawn(undefined, who);
    assert.match(error ?? "", pattern);
    assert.ok(error.includes(home.name), `names the others: ${error}`);
  };
  await refused("nobody", /This workspace has no worker "nobody"\. Choose another \(/);
  // Another organization's looks the same as none.
  await refused(foreign.name, /This workspace has no worker/);
  await refused(off.name, /can't take a subagent\. It is turned off\./);
  await refused(away.name, /can't take a subagent\. It is offline\./);
  const [{ n }] = await sql`select count(*) as n from subagents where parent_session_id = ${sessionId}`;
  assert.equal(n, 0);

  const { workspace } = await managed();
  await call(`${workspace.base}/image`, {
    method: "PUT", body: { kind: "registry", image: "ubuntu:24.04" }, headers: admin.headers, status: 200,
  });
  assert.equal((await spawn(local.name)).subagents.length, 1, "another workspace's image doesn't matter");
});

test("a workspace with its own image needs a worker that has it, or is making it", async () => {
  const { workspace, home, spawn, tool } = await managed();
  const local = await worker({ runtime: "local" });
  await call(`${workspace.base}/image`, {
    method: "PUT", body: { kind: "registry", image: "ubuntu:24.04" }, headers: admin.headers, status: 200,
  });
  assert.match((await spawn(local.name)).error, /has its own image, and this worker doesn't run agents in containers/);
  await home.beat({ status: ready(), images: [] });
  // The worker makes other workspaces' images too.
  const [{ image_id: id }] = await sql`select image_id from workspace_images where workspace_id = ${workspace.id}`;
  const [first] = (await spawn(home.name)).subagents;
  assert.match(first.waits, /still making this workspace's image/);
  await home.beat({ status: ready(), images: [{ id, state: "failed", error: "No such image" }] });
  assert.match((await spawn(home.name)).error, /couldn't make this workspace's image: No such image\./);
  await home.beat({ status: ready(), images: [{ id, state: "ready" }] });
  const { workers } = await tool("list_workers");
  assert.equal(workers.find(({ name }) => name === home.name).available, true);
  assert.deepEqual(idsOf(await home.claim()), [await runOf(first)]);
});

test("the answer says when a subagent waits, and its session says for what", async () => {
  const { workspace, spawn, tool } = await managed();
  const small = await worker({}, { slots: 2 });
  const other = await worker();
  const { subagents } = await spawn(small.name, small.name, small.name);
  // They count for each other: the third finds both slots taken.
  assert.deepEqual(subagents.map(({ waits }) => waits), [undefined, undefined, "All its 2 slots are in use, so it waits for a free one."]);
  assert.equal((await small.claim(2)).length, 2);
  await small.beat({ slots: 2, status: ready() }, (await Promise.all(subagents.slice(0, 2).map(runOf))).map((runId) => ({ runId, attempt: 1, state: "running" })));

  const third = subagents[2];
  await notice(workspace, third, new RegExp(`^All 2 slots of "${small.name}", which the manager chose for this subagent, are in use\\.`));
  await goOffline(small);
  await notice(workspace, third, new RegExp(`^The manager chose "${small.name}" for this subagent, which isn't available\\.`));
  assert.deepEqual(await other.claim(), []);
  const listed = (await tool("list_subagents")).subagents[2];
  assert.equal(listed.worker, small.name);
  assert.match(listed.waiting, /isn't available/);

  // The first two hadn't started, so they went back in the queue: they wait for it as well.
  await small.beat({ status: ready() });
  assert.deepEqual(idsOf(await small.claim()).sort(), (await Promise.all(subagents.map(runOf))).sort());
});

test("a subagent that waits for a removed worker fails, and its manager is woken to choose another", async () => {
  const { sessionId, home, run, tool, spawn } = await managed();
  const [gone, other] = [await worker(), await worker()];
  const { subagents } = await spawn(gone.name, gone.name);
  // One is only queued, the other claimed and not started.
  assert.equal((await gone.claim(1)).length, 1);
  await finishRun(baseUrl, run);
  const { data } = await call(`/workers/${gone.name}`, { method: "DELETE", headers: admin.headers, status: 200 });
  assert.deepEqual(data, { failed: 2, requeued: 0 });
  for (const { id } of subagents) {
    const [row] = await sql`select status, error from subagents where id = ${id}`;
    assert.equal(row.status, "failed");
    assert.match(row.error, /which was chosen for this subagent, was removed before it started/);
  }

  let woken;
  for (let i = 0; !woken && i < 40; i++) [woken] = await home.claim(1);
  const [{ session_id, trigger }] = await sql`select session_id, trigger from runs where id = ${woken.runId}`;
  assert.deepEqual([session_id, trigger], [sessionId, "wake"]);

  const [first, second] = subagents;
  const { error } = await tool("retry_subagent", { id: first.id }, woken);
  assert.match(error, new RegExp(`^It was to run on a worker you chose\\. This workspace has no worker "${gone.name}"`));
  assert.equal((await tool("retry_subagent", { id: first.id, worker: other.name }, woken)).worker, other.name);
  assert.equal((await tool("retry_subagent", { id: second.id, worker: "any" }, woken)).worker, undefined);
  assert.deepEqual(idsOf(await home.claim()), [await runOf(second)]);
  assert.deepEqual(idsOf(await other.claim()), [await runOf(first)]);
});

test("a retry stays on the worker chosen for the subagent", async () => {
  const { home, spawn, tool } = await managed();
  const chosen = await worker();
  const [subagent] = (await spawn(chosen.name)).subagents;
  const [claimed] = await chosen.claim();
  await finishRun(baseUrl, claimed, { status: "failed", error: "Out of memory." });
  assert.equal((await tool("retry_subagent", { id: subagent.id })).worker, chosen.name);
  assert.deepEqual(await home.claim(), []);
  assert.deepEqual(idsOf(await chosen.claim()), [await runOf(subagent)]);
});
