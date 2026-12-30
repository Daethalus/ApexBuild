// A worker follows its server's build: runs are never cut off for it, and it goes
// on as before when the update fails or isn't wanted any more.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { SelfUpdate } from "../src/updater.ts";
import { claimed, deferred, FakeProvider, makeWorker, StubBackend, waitFor } from "./fakes.ts";

const OLD = "sha-000000000001";
const NEW = "sha-000000000002";

function setup(t: TestContext, self: Partial<SelfUpdate> = {}) {
  const backend = new StubBackend();
  backend.set({ runtime: "container", slots: 2 });
  const provider = new FakeProvider();
  const steps: string[] = [];
  const { worker, logs } = makeWorker(backend, provider, 2, {
    heartbeatMs: 20,
    times: { pollMs: 5, replaceMs: 100 },
    selfUpdate: {
      build: OLD,
      problem: async () => null,
      download: async (_engine, build) => void steps.push(`download ${build}`),
      replace: async (_engine, build) => void steps.push(`replace ${build}`),
      ...self,
    },
  });
  // Also when the test fails: a worker that goes on would keep the process.
  t.after(() => worker.stop());
  const last = () => backend.heartbeats.at(-1);
  return { backend, provider, worker, logs, steps, last };
}

test("a worker says which build it is, and why it can't become another", async (t) => {
  const { backend, worker, last } = setup(t, { problem: async () => "it runs in no container." });
  worker.start();
  await waitFor("the reason", () => last()?.version?.reason);
  assert.deepEqual(last()?.version, { build: OLD, updatable: false, reason: "It can't update itself: it runs in no container." });
  // Without containers there is nothing it could be replaced in.
  backend.set({ runtime: "local" });
  await waitFor("the other reason", () => /without Docker or Podman/.test(last()?.version?.reason ?? ""));
  await worker.stop();

  const plain = new StubBackend();
  const { worker: other } = makeWorker(plain, new FakeProvider(), 1, { heartbeatMs: 20 });
  other.start();
  await waitFor("heartbeats", () => plain.heartbeats.length > 2);
  assert.ok(!("version" in plain.heartbeats.at(-1)!), "one that wasn't published says nothing");
  await other.stop();
});

test("it downloads beside its runs, takes no new ones, and is replaced after the last", async (t) => {
  const gate = deferred<void>();
  const { backend, provider, worker, steps, last } = setup(t, { download: () => gate.promise });
  backend.batches.push([claimed()]);
  worker.start();
  await waitFor("the first run", () => worker.tracked[0]?.state === "running");
  backend.answer = { update: { build: NEW } };
  await waitFor("the download", () => last()?.update?.state === "downloading");
  assert.equal(last()?.status?.state, "ready");
  backend.push([claimed()]);
  await waitFor("a run during the download", () => provider.sandboxes.length === 2);
  assert.ok(last()?.version?.updatable);

  provider.sandboxes[1]!.exit.resolve({ ok: true });
  await waitFor("the second run's end", () => worker.tracked.length === 1);
  gate.resolve();
  await waitFor("the wait", () => last()?.update?.state === "waiting");
  assert.equal(last()?.status?.state, "preparing");
  assert.match(last()!.status!.message!, /no new runs until the last one is over/);
  const { claimCalls } = backend;
  backend.push([claimed()]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(backend.claimCalls, claimCalls, "a free slot stays free");
  assert.equal(steps.length, 0);
  assert.equal(provider.sandboxes[0]!.destroyed, 0, "the run goes on");

  provider.sandboxes[0]!.exit.resolve({ ok: true });
  await waitFor("the replacement", () => steps.includes(`replace ${NEW}`));
  assert.equal(last()?.update?.state, "replacing", "the server heard of it before");
  assert.equal(provider.sandboxes.length, 2);
  await worker.drain(1_000);
});

test("it isn't replaced while the server doesn't answer", async (t) => {
  const gate = deferred<void>();
  const { backend, worker, steps, last } = setup(t, { download: () => gate.promise });
  worker.start();
  backend.answer = { update: { build: NEW } };
  await waitFor("the download", () => last()?.update);
  backend.heartbeatFailures = 1_000;
  gate.resolve();
  await waitFor("some failures", () => backend.heartbeatFailures < 990);
  assert.ok(!steps.includes(`replace ${NEW}`));
  backend.heartbeatFailures = 0;
  await waitFor("the replacement", () => steps.includes(`replace ${NEW}`));
  await worker.stop();
});

test("not wanted any more: it takes runs again", async (t) => {
  const { backend, provider, worker, steps, last } = setup(t);
  backend.batches.push([claimed()]);
  worker.start();
  await waitFor("the run", () => worker.tracked[0]?.state === "running");
  backend.answer = { update: { build: NEW } };
  await waitFor("the wait", () => last()?.update?.state === "waiting");
  backend.answer = {};
  await waitFor("the end of it", () => !last()?.update && last()?.status?.state === "ready");
  backend.push([claimed()]);
  await waitFor("a new run", () => provider.sandboxes.length === 2);
  assert.deepEqual(steps, [`download ${NEW}`]);
  await worker.stop();
});

test("a failed update is reported and stays that way until the server asks again", async (t) => {
  let failures = 1;
  const { backend, provider, worker, steps, last, logs } = setup(t, {
    download: async () => {
      steps.push("download");
      if (failures-- > 0) throw new Error("Couldn't pull it: no space left on device");
    },
  });
  worker.start();
  backend.answer = { update: { build: NEW } };
  await waitFor("the failure", () => last()?.update?.state === "failed");
  assert.match(last()!.update!.message!, /no space left/);
  assert.match(logs.join("\n"), /failed, going on as before/);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(steps.length, 1, "not again and again");
  backend.push([claimed()]);
  await waitFor("a run", () => provider.sandboxes.length === 1);
  backend.answer = {};
  await waitFor("nothing to do", () => !last()?.update);
  backend.answer = { update: { build: NEW } };
  await waitFor("the second try", () => steps.length === 2);
  await worker.stop();
});

test("a replacement that never comes is a failure, and the server's own build is none to follow", async (t) => {
  const { backend, provider, worker, steps, last } = setup(t);
  worker.start();
  backend.answer = { update: { build: OLD } };
  await waitFor("heartbeats", () => backend.heartbeats.length > 4);
  assert.equal(last()?.update, undefined);
  backend.answer = { update: { build: NEW } };
  await waitFor("the failure", () => last()?.update?.state === "failed");
  assert.deepEqual(steps, [`download ${NEW}`, `replace ${NEW}`]);
  assert.match(last()!.update!.message!, /wasn't replaced/);
  backend.push([claimed()]);
  await waitFor("a run", () => provider.sandboxes.length === 1);
  await worker.stop();
});
