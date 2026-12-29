// The copies of repositories, with a fake store: when they are updated, on whose
// behalf, and what is deleted.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { ClaimedRepository } from "@apex/protocol/dispatch";
import type { RepositoryStore, RepositoryUpdate, SessionDataStore } from "@apex/provider";

import { claimed, deferred, FakeProvider, makeWorker, StubBackend, waitFor } from "./fakes.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";

class FakeCopies implements RepositoryStore {
  readonly copies = new Set<string>();
  readonly updates: RepositoryUpdate[] = [];
  readonly removed: string[] = [];
  failure: Error | null = null;
  gate: Promise<void> | null = null;
  aborted = 0;
  list = async () => [...this.copies].map((id) => ({ id, bytes: 5 }));
  update = async (repository: RepositoryUpdate, signal: AbortSignal) => {
    this.updates.push(repository);
    if (this.gate) await Promise.race([this.gate, new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Aborted."))))]).catch((error) => (this.aborted++, Promise.reject(error)));
    if (this.failure) throw this.failure;
    this.copies.add(repository.id);
  };
  remove = async (id: string) => {
    this.removed.push(id);
    this.copies.delete(id);
  };
}

const nothing: SessionDataStore = { list: async () => [], apply: async () => {} };

async function setup(t: TestContext) {
  const backend = new StubBackend();
  const copies = new FakeCopies();
  const provider = Object.assign(new FakeProvider(), { repositories: copies, sessionData: nothing });
  backend.repositoryAccess = (_, id) => ({ ok: true, repository: { id, name: `repo-${id[0]}`, url: `https://x.example/${id[0]}`, defaultBranch: "main" }, auth: { username: "u", token: `t-${id[0]}` } });
  const { worker, logs } = makeWorker(backend, provider, 8, { heartbeatMs: 20, times: { reportMs: 30, soonMs: 5 } });
  t.after(() => worker.stop());
  worker.start();
  const run = (repositories?: ClaimedRepository[]) => {
    const claim = { ...claimed(), ...(repositories && { repositories }) };
    backend.push([claim]);
    return claim;
  };
  return { backend, copies, provider, worker, logs, run };
}

test("a claimed run is told which copies it may read, and doesn't wait for their update", async (t) => {
  const { backend, copies, provider, run } = await setup(t);
  const gate = deferred<void>();
  copies.gate = gate.promise;
  const claim = run([{ id: A, update: true }, { id: B }]);
  await waitFor("it", () => provider.specs.length === 1);
  assert.deepEqual(provider.specs[0]!.repositories, [A, B]);
  await waitFor("it", () => copies.updates.length === 1);
  assert.deepEqual(copies.updates, [{ id: A, url: "https://x.example/a", auth: { username: "u", token: "t-a" } }]);
  assert.deepEqual(backend.repositoryAsks, [{ runId: claim.runId, id: A }], "only what should be updated, on behalf of the run");
  gate.resolve();
  await waitFor("it", () => backend.heartbeats.some(({ sessionData }) => sessionData?.copies?.[0]?.id === A));
  run();
  await waitFor("it", () => provider.specs.length === 2);
  assert.equal(provider.specs[1]!.repositories, undefined);
});

test("one at a time, not again right after, and a failure only costs the next runs time", async (t) => {
  const { copies, provider, logs, run, backend } = await setup(t);
  const gate = deferred<void>();
  copies.gate = gate.promise;
  copies.failure = new Error("could not resolve host");
  run([{ id: A, update: true }, { id: B, update: true }]);
  run([{ id: A, update: true }]);
  await waitFor("it", () => provider.specs.length === 2);
  assert.equal(copies.updates.length, 1);
  gate.resolve();
  await waitFor("it", () => copies.updates.length === 2);
  run([{ id: A, update: true }, { id: B, update: true }]);
  await waitFor("it", () => provider.specs.length === 3);
  assert.deepEqual(copies.updates.map(({ id }) => id), [A, B]);
  assert.match(logs.join("\n"), /copy of repo-a failed.*could not resolve host/);
  assert.deepEqual(backend.exits, []);
});

test("a refusal isn't an attempt: the next run asks again", async (t) => {
  const { backend, copies, provider, run } = await setup(t);
  const allow = backend.repositoryAccess;
  backend.repositoryAccess = () => ({ ok: false, error: "The run has ended." });
  run([{ id: A, update: true }]);
  await waitFor("it", () => backend.repositoryAsks.length === 1 && provider.specs.length === 1);
  backend.repositoryAccess = allow;
  run([{ id: A, update: true }]);
  await waitFor("it", () => copies.copies.has(A));
});

test("what the server gives up is deleted, but not what a run got since the report", async (t) => {
  const { backend, copies, provider, run } = await setup(t);
  copies.copies.add(A).add(B);
  backend.answer = { deleteCopies: [B] };
  await waitFor("it", () => copies.removed.length > 0);
  assert.deepEqual([...copies.copies], [A]);

  // The report was made, then a run is claimed, then the answer comes.
  const answer = deferred<void>();
  backend.answer = {};
  const heartbeat = backend.heartbeat.bind(backend);
  let held = false;
  backend.heartbeat = async (report) => {
    if (!report.sessionData?.copies || held) return heartbeat(report);
    held = true;
    await answer.promise;
    return { ...(await heartbeat(report)), deleteCopies: [A] };
  };
  await waitFor("it", () => held);
  run([{ id: A }]);
  await waitFor("it", () => provider.specs.length === 1);
  const before = backend.heartbeats.length;
  answer.resolve();
  await waitFor("it", () => backend.heartbeats.length > before + 2);
  assert.deepEqual([...copies.copies], [A]);
});

test("a worker that stops gives an update up", async (t) => {
  const { copies, provider, worker, run } = await setup(t);
  copies.gate = new Promise(() => {});
  run([{ id: A, update: true }]);
  await waitFor("it", () => copies.updates.length === 1);
  await worker.stop();
  assert.equal(copies.aborted, 1);
  assert.equal(provider.closed, 1);
});
