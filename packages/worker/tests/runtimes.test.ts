// A worker that follows its settings: which provider takes which run, and that
// none is left behind.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { WorkerSettings } from "@apex/protocol/worker-settings";
import type { ContainerEngine } from "@apex/provider/engine";

import type { ProviderSource } from "../src/runtimes.ts";
import type { WorkerOptions } from "../src/worker.ts";
import { claimed, deferred, FakeProvider, machine, makeWorker, no, StubBackend, waitFor } from "./fakes.ts";

/** Makes a provider per call, named by what the settings ask for, and records all. */
class Source implements ProviderSource {
  readonly made: FakeProvider[] = [];
  readonly names: string[] = [];
  readonly detections: string[] = [];
  /** The next `create` waits for it. */
  gate: Promise<void> | null = null;
  failure: string | null = null;
  machine = machine();
  /** Makers at work, and the most there ever were. */
  busy = 0;
  most = 0;

  detect = async (engine: string) => {
    this.detections.push(engine);
    return this.machine;
  };

  create: ProviderSource["create"] = async ({ settings }) => {
    const name = `${settings.runtime}${settings.sandbox ? "+sandbox" : ""}${settings.cpus ? `/${settings.cpus}` : ""}`;
    this.names.push(name);
    this.most = Math.max(this.most, ++this.busy);
    try {
      const { gate } = this;
      this.gate = null;
      await gate;
      if (this.failure) throw new Error(this.failure);
      const provider = new FakeProvider(name);
      this.made.push(provider);
      return provider;
    } finally {
      this.busy--;
    }
  };

  leftOn: NonNullable<ProviderSource["leftOn"]> = async () => null;

  get open() {
    return this.made.filter((provider) => !provider.closed).map((provider) => provider.name);
  }
}

function setup(settings: Partial<WorkerSettings>, extra: Partial<WorkerOptions> = {}) {
  const backend = new StubBackend();
  backend.set(settings);
  const source = new Source();
  // A test may replace them.
  const replaceable: ProviderSource = {
    detect: (engine) => source.detect(engine),
    create: (...args) => source.create(...args),
    leftOn: (...args) => source.leftOn(...args),
  };
  const times = { retryMinMs: 20, retryMaxMs: 40, ...extra.times };
  const { worker, logs } = makeWorker(backend, replaceable, 4, { heartbeatMs: 30, ...extra, times });
  const status = () => backend.heartbeats.at(-1)?.status;
  const ready = (revision = backend.settings!.revision) =>
    waitFor("ready", () => status()?.state === "ready" && status()?.revision === revision);
  return { backend, source, worker, logs, status, ready };
}

const CONTAINER = { runtime: "container" } as const;

test("a new provider takes the runs claimed from then on; the old one closes after its last", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready } = setup(CONTAINER);
  worker.start();
  await ready();
  const first = claimed();
  backend.push([first]);
  await waitFor("the first run", () => worker.tracked[0]?.state === "running");

  backend.set({ sandbox: true });
  await ready();
  assert.equal(source.made[0].closed, 0, "it still has a run");
  const second = claimed();
  backend.push([second]);
  await waitFor("the second run", () => source.made[1]?.sandboxes.length);
  assert.equal(source.made[1].specs[0].runId, second.runId);
  assert.equal(source.made[1].specs[0].owner, "tester");
  assert.equal(backend.claims.at(-1)?.provider, "container+sandbox");

  source.made[0].sandboxes[0].exit.resolve({ ok: true });
  await waitFor("the old one to close", () => source.made[0].closed);
  assert.deepEqual(source.open, ["container+sandbox"]);
  await worker.stop();
  assert.deepEqual(source.made.map((provider) => provider.closed), [1, 1]);
});

test("slots, enabled and session data count without a new provider", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready } = setup({ slots: 1 });
  worker.start();
  await ready();
  await waitFor("a claim", () => backend.claims.at(-1)?.slots === 1);
  backend.set({ slots: 3 });
  await waitFor("a claim for three", () => backend.claims.at(-1)?.slots === 3);
  await waitFor("the heartbeat", () => backend.heartbeats.at(-1)?.slots === 3);

  backend.set({ enabled: false });
  await ready();
  const claims = backend.claimCalls;
  backend.push([claimed()]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(backend.claimCalls, claims, "off: nothing is claimed");
  assert.equal(worker.tracked.length, 0);
  backend.set({ enabled: true, sessionData: { compactAfterHours: 1, keepDays: 1, subagentKeepDays: 1, maxGb: 1 } });
  await waitFor("the run", () => worker.tracked.length === 1);
  assert.equal(source.made.length, 1);
  await worker.stop();
});

test("the server's settings hold, also with a lower revision than before: it got a backup back", { timeout: 60_000 }, async (t) => {
  const { backend, source, worker, ready, status } = setup(CONTAINER);
  t.after(() => worker.stop());
  const old = backend.settings!;
  backend.set({ cpus: 2 });
  worker.start();
  await ready();
  backend.settings = old;
  await waitFor("the first", () => status()?.revision === 1 && status()?.state === "ready");
  assert.deepEqual(source.names, ["container/2", "container"]);
  await worker.stop();
});

test("changes while a provider is made: one at a time, only the last is used, the others are closed", { timeout: 60_000 }, async () => {
  const { backend, source, worker, status, ready } = setup(CONTAINER);
  const gate = deferred<void>();
  source.gate = gate.promise;
  worker.start();
  await waitFor("the first", () => source.names.length === 1);
  for (const cpus of [1, 2, 3]) {
    backend.set({ cpus });
    await waitFor(`revision ${cpus + 1}`, () => status()?.revision === cpus + 1);
  }
  assert.equal(status()?.state, "preparing");
  assert.match(status()?.message ?? "", /Getting containers ready/);
  assert.deepEqual(source.names, ["container"]);
  assert.equal(backend.claimCalls, 0);
  gate.resolve();
  await ready();
  assert.deepEqual(source.names, ["container", "container/3"]);
  assert.equal(source.most, 1);
  assert.deepEqual(source.open, ["container/3"]);
  await worker.stop();
  assert.deepEqual(source.open, []);
});

test("changed there and back: the provider in the making, or the one with runs, is used", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready, status } = setup(CONTAINER);
  const gate = deferred<void>();
  source.gate = gate.promise;
  worker.start();
  await waitFor("the first", () => source.names.length === 1);
  backend.set({ cpus: 1 });
  await waitFor("the change", () => status()?.revision === 2);
  backend.set({ cpus: null });
  await waitFor("the change back", () => status()?.revision === 3);
  gate.resolve();
  await ready();
  assert.deepEqual(source.names, ["container"]);

  backend.push([claimed()]);
  await waitFor("the run", () => worker.tracked[0]?.state === "running");
  backend.set({ cpus: 4 });
  await ready();
  backend.set({ cpus: null });
  await ready();
  assert.deepEqual(source.names, ["container", "container/4"]);
  assert.deepEqual(source.open, ["container"]);
  await worker.stop();
});

test("the local runtime doesn't wait for a container provider in the making", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready } = setup(CONTAINER);
  const gate = deferred<void>();
  source.gate = gate.promise;
  worker.start();
  await waitFor("the first", () => source.names.length === 1);
  backend.set({ runtime: "local" });
  await ready();
  assert.deepEqual(source.open, ["local"]);
  gate.resolve();
  await waitFor("the late one to close", () => source.made.length === 2 && source.open.length === 1);
  await worker.stop();
});

test("a failure is a problem in the provider's words, and is tried again", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready, status, logs } = setup(CONTAINER);
  source.failure = "The image can't run here.";
  worker.start();
  await waitFor("the problem", () => status()?.state === "problem");
  assert.equal(status()?.message, "The image can't run here.");
  await waitFor("more tries", () => source.names.length > 3);
  assert.equal(backend.claimCalls, 0);
  assert.ok(!source.names.includes("local"), "never another runtime");
  assert.equal(logs.filter((line) => line.startsWith("Can't run agents")).length, 1);
  source.failure = null;
  await ready();
  await waitFor("a claim", () => backend.claimCalls > 0);
  await worker.stop();
});

test("what the machine lacks is a problem, repaired as soon as it is there", { timeout: 60_000 }, async () => {
  const { source, worker, ready, status, backend } = setup(
    { runtime: "container", gpu: true },
    { times: { retryMinMs: 60_000, retryMaxMs: 60_000, detectMs: 50 } }
  );
  source.machine = machine({ gpu: no("NVIDIA's container toolkit isn't installed.") });
  worker.start();
  await waitFor("the problem", () => status()?.message === "NVIDIA's container toolkit isn't installed.");
  assert.equal(source.names.length, 0);
  assert.equal(backend.heartbeats.at(-1)?.capabilities?.gpu.available, false);
  source.machine = machine();
  await ready();

  // The engine stops while it has a run: no new ones, and the old provider goes with its last.
  backend.push([claimed()]);
  await waitFor("the run", () => worker.tracked[0]?.state === "running");
  source.machine = machine({ docker: no("Docker isn't running.") });
  await waitFor("the problem", () => status()?.message === "Docker isn't running.");
  assert.equal(source.made[0].closed, 0);
  source.machine = machine();
  await ready();
  source.made[0].sandboxes[0].exit.resolve({ ok: true });
  await waitFor("the old one to close", () => source.made[0].closed);
  await worker.stop();
});

test("the engine stops before anybody looked: a run it can't make goes back once the server knows, and waits", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready, status } = setup(CONTAINER);
  worker.start();
  await ready();
  source.machine = machine({ docker: no("Docker isn't running.") });
  source.made[0].failWith = new Error("Couldn't create the container.");
  let told: unknown;
  backend.onExit = () => (told = status());
  backend.push([claimed()]);
  await waitFor("the run back", () => backend.exits.length === 1);
  assert.equal(backend.exits[0].exit.stage, "create");
  assert.deepEqual(told, { revision: 1, state: "problem", message: "Docker isn't running." });
  source.machine = machine();
  await ready();
  await worker.stop();

  // With the engine there it was something else, and the provider stays.
  const other = setup(CONTAINER);
  other.worker.start();
  await other.ready();
  other.source.made[0].failWith = new Error("No space left on device.");
  other.backend.push([claimed()]);
  await waitFor("the run back", () => other.backend.exits.length === 1);
  assert.equal(other.status()?.state, "ready");
  assert.equal(other.source.made.length, 1);
  await other.worker.stop();
});

const slowMachine = (part: "docker" | "gpu") => ({
  ...machine(part === "docker" ? { docker: no("Docker doesn't answer. Restart it.") } : { gpu: no("docker run didn't finish within 30 s.") }),
  slow: [part],
});

for (const part of ["docker", "gpu"] as const) {
  test(`a machine too slow to answer (${part}) gets no new runs, but its image goes on being built`, { timeout: 60_000 }, async (t) => {
    const { backend, source, worker, ready, status, logs } = setup({ runtime: "container", gpu: true }, { times: { detectMs: 40 } });
    t.after(() => worker.stop());
    backend.answer = { images: [{ id: "img_1", source: { kind: "registry", image: "node:24" } }] };
    const build = deferred<void>();
    const builds: AbortSignal[] = [];
    let built = false;
    const create = source.create;
    source.create = async (...args) => {
      const provider = (await create(...args)) as FakeProvider;
      provider.images = {
        list: async () => (built ? [{ id: "img_1", sizeBytes: 1 }] : []),
        prepare: async (_request, _hooks, signal) => {
          builds.push(signal);
          await build.promise;
          built = true;
          return { sizeBytes: 1 };
        },
        prune: async () => {},
      };
      return provider;
    };
    worker.start();
    await waitFor("the build", () => builds.length === 1);
    await ready();
    backend.push([claimed()]);
    await waitFor("a run", () => worker.tracked[0]?.state === "running");

    source.machine = slowMachine(part);
    await waitFor("the problem", () => /^Docker is too slow for new runs now\./.test(status()?.message ?? ""));
    assert.equal(status()?.state, "problem");
    const looks = source.detections.length;
    await waitFor("more looks", () => source.detections.length > looks + 3);
    const claims = backend.claimCalls;
    backend.push([claimed()]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(backend.claimCalls, claims, "nothing is claimed");
    assert.equal(builds[0].aborted, false, "the build goes on");
    assert.equal(source.made[0].closed, 0);
    assert.equal(worker.tracked.length, 1, "so does the run");
    // What it can do is what was last seen, so the page doesn't take the switch for the GPU away.
    assert.equal(backend.heartbeats.at(-1)?.capabilities?.gpu.available, true);
    assert.equal(logs.filter((line) => line.includes("too slow")).length, 1, "said once");

    build.resolve();
    source.machine = machine();
    await ready();
    await waitFor("the second run", () => worker.tracked.length === 2);
    assert.equal(builds.length, 1, "built once");
    assert.equal(source.made.length, 1, "the same provider all the time");
  });
}

test("an engine that was slow and then is gone: the provider is given up, and made again when it is back", { timeout: 60_000 }, async () => {
  const { source, worker, ready, status } = setup(CONTAINER, { times: { detectMs: 40 } });
  worker.start();
  await ready();
  source.machine = slowMachine("docker");
  await waitFor("slow", () => /too slow/.test(status()?.message ?? ""));
  source.machine = machine({ docker: no("Docker isn't running.") });
  await waitFor("gone", () => status()?.message === "Docker isn't running.");
  await waitFor("the provider to close", () => source.made[0].closed);
  source.machine = machine();
  await ready();
  assert.equal(source.made.length, 2);
  await worker.stop();
});

test("a run that a slow engine couldn't make goes back once the server knows", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready, status } = setup(CONTAINER);
  worker.start();
  await ready();
  source.machine = slowMachine("docker");
  source.made[0].failWith = new Error("docker create didn't finish within 60 s.");
  let told: unknown;
  backend.onExit = () => (told = status()?.state);
  backend.push([claimed()]);
  await waitFor("the run back", () => backend.exits.length === 1);
  assert.equal(told, "problem", "or it would be claimed here again");
  assert.equal(source.made[0].closed, 0);
  await worker.stop();
});

test("what only a container can tell: tried by the provider, then looked at again at once", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready } = setup({ runtime: "container", sandbox: true });
  const unknown = { available: false, unknown: true, reason: "Not known yet." } as const;
  source.machine = machine({ sandbox: unknown, gpu: unknown });
  const { create } = source;
  source.create = async (...args) => {
    const provider = await create(...args);
    source.machine = machine({ gpu: no("No GPU.") });
    return provider;
  };
  worker.start();
  await ready();
  await waitFor("the new look", () => backend.heartbeats.at(-1)?.capabilities?.sandbox.available);
  assert.deepEqual(backend.heartbeats.at(-1)?.capabilities?.gpu, no("No GPU."));
  assert.equal(source.made.length, 1);
  await worker.stop();
});

test("with neither engine installed the problem says so", { timeout: 60_000 }, async () => {
  const { source, worker, status } = setup(CONTAINER);
  source.machine = machine({ docker: no("Docker isn't installed: there is no docker command.") });
  worker.start();
  await waitFor("the problem", () => status()?.state === "problem");
  assert.equal(status()?.message, "Neither Docker nor Podman is installed.");
  await worker.stop();
});

test("a stop or drain while a provider is made leaves none open", { timeout: 60_000 }, async () => {
  for (const end of ["stop", "drain"] as const) {
    const { source, worker, backend } = setup(CONTAINER);
    const gate = deferred<void>();
    source.gate = gate.promise;
    worker.start();
    await waitFor("the making", () => source.names.length === 1);
    let ended = false;
    const done = (end === "stop" ? worker.stop() : worker.drain(60_000)).then(() => (ended = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(ended, false, "it waits for the provider");
    gate.resolve();
    await done;
    assert.equal(source.made.length, 1);
    assert.deepEqual(source.open, []);
    assert.equal(backend.claimCalls, 0);
  }
});

test("a provider nobody wants any more is told to stop, also when its settings come back", { timeout: 60_000 }, async () => {
  const { backend, source, worker, ready, status } = setup({ ...CONTAINER, cpus: 1 });
  const { create } = source;
  const signals: AbortSignal[] = [];
  let slow = true;
  source.create = async (config, detected, signal) => {
    signals.push(signal);
    // A download that only ends when it is told to.
    if (slow) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Stopped."))));
    return create(config, detected, signal);
  };
  worker.start();
  await waitFor("the first", () => signals.length === 1);
  backend.set({ cpus: 2 });
  await waitFor("the second", () => signals.length === 2);
  assert.equal(signals[0].aborted, true);
  backend.set({ cpus: 1 });
  await waitFor("the first settings again", () => signals.length === 3);
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, true, false]);
  assert.notEqual(status()?.state, "problem", "being stopped isn't a problem");
  slow = false;
  backend.set({ cpus: 3 });
  await ready();
  assert.deepEqual(source.open, ["container/3"]);
  slow = true;
  backend.set({ cpus: 4 });
  await waitFor("one more", () => signals.length === 5);
  const begun = Date.now();
  await worker.stop();
  assert.ok(Date.now() - begun < 2_000);
  assert.deepEqual(source.open, []);
});

test("heartbeats stay on time whatever a provider does", { timeout: 60_000 }, async () => {
  const never = new Promise<never>(() => {});
  const { backend, worker, source } = setup({ runtime: "local" });
  source.detect = () => never;
  source.create = async () => {
    const provider = new FakeProvider();
    provider.create = () => never;
    provider.sessionData = { list: () => never, apply: () => never };
    provider.images = { list: () => never, prune: () => never, prepare: () => never };
    return provider;
  };
  backend.answer = { images: [{ id: "img_a", source: { kind: "registry", image: "x" } }] };
  worker.start();
  await waitFor("a claim", () => backend.claimCalls > 0);
  backend.push([claimed()]);
  await waitFor("the run", () => worker.tracked.length === 1);
  const from = backend.heartbeats.length;
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(backend.heartbeats.length - from >= 10, `${backend.heartbeats.length - from} heartbeats in 600 ms`);
  assert.equal(backend.heartbeats.at(-1)?.sandboxes[0].state, "creating");
  // Not stopped: this provider would hold it for the whole time a stop may take.
  backend.heartbeat = async () => {
    throw new Error("Over.");
  };
  void worker.stop();
});

test("a session's files: reported, acted on in the background, never under a run", { timeout: 60_000 }, async () => {
  const { backend, worker, source, ready } = setup(CONTAINER, { times: { reportMs: 60_000, soonMs: 20 } });
  const applied: string[] = [];
  const kept = new Set(["s-old", "s-busy"]);
  const packing = deferred<void>();
  const { create } = source;
  source.create = async (...args) => {
    const provider = (await create(...args)) as FakeProvider;
    provider.sessionData = {
      list: async () => [...kept].map((sessionId) => ({ sessionId, state: "ready" as const, bytes: sessionId.length })),
      freeBytes: () => 12_345,
      apply: async (actions) => {
        for (const { sessionId } of actions) {
          applied.push(sessionId);
          kept.delete(sessionId);
          if (sessionId === "s-old") await packing.promise;
        }
      },
    };
    return provider;
  };
  backend.batches.push([{ ...claimed(), session: { id: "s-busy", kind: "chat" }, imageId: "img_x" }]);
  worker.start();
  await ready();
  await waitFor("the run", () => source.made[0]?.sandboxes.length);
  assert.deepEqual(source.made[0].specs[0].session, { id: "s-busy", kind: "chat" });
  assert.equal(source.made[0].specs[0].imageId, "img_x");

  const reports = () => backend.heartbeats.flatMap(({ sessionData }) => (sessionData ? [sessionData] : []));
  await waitFor("the first report", () => reports().length === 1);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(reports().length, 1, "not with every heartbeat");
  assert.deepEqual(reports()[0].items.map((item) => item.sessionId), ["s-busy", "s-old"], "the largest first");
  assert.equal(reports()[0].freeBytes, 12_345);

  backend.answer = {
    sessionData: [
      { sessionId: "s-busy", engine: "docker", action: "delete" },
      { sessionId: "s-old", engine: "docker", action: "delete" },
      { sessionId: "s-late", engine: "docker", action: "delete" },
      { sessionId: "s-there", engine: "podman", action: "delete" },
    ],
  };
  // A new session's files make the next list differ.
  kept.add("s-new");
  source.made[0].sandboxes[0].destroyGate = new Promise((resolve) => setTimeout(resolve, 100));
  const [run] = worker.tracked;
  backend.push([{ ...claimed(), session: { id: "s-other", kind: "chat" } }]);
  await waitFor("the other run", () => source.made[0].sandboxes.length === 2);
  source.made[0].sandboxes[1].exit.resolve({ ok: true });
  await waitFor("the action", () => applied.length > 0);
  // While that takes its time, another session of the same answer has a run and leaves new work.
  backend.push([{ ...claimed(), session: { id: "s-late", kind: "chat" } }]);
  await waitFor("the late run", () => source.made[0].sandboxes.length === 3);
  source.made[0].sandboxes[2].exit.resolve({ ok: true });
  await waitFor("its end", () => worker.tracked.length === 1);
  backend.answer = {};
  packing.resolve();
  await waitFor("the report after it", () => reports().at(-1)?.items.every((item) => item.sessionId !== "s-old"));
  assert.deepEqual(applied, ["s-old"], "one has a run, one had one since, and one is about another engine's copy");
  assert.ok(reports().every(({ items }) => items.every(({ engine }) => engine === "docker")));
  assert.equal(backend.claims[0].engine, "docker");

  // The session's next run waits until the last one's sandbox is gone.
  backend.push([{ ...claimed(), session: { id: "s-busy", kind: "chat" } }]);
  source.made[0].sandboxes[0].exit.resolve({ ok: true });
  await waitFor("the next run", () => source.made[0].sandboxes.length === 4);
  assert.equal(source.made[0].sandboxes[0].destroyed, 1);
  assert.ok(!worker.tracked.includes(run));
  await worker.stop();
});

test("a stop doesn't wait for packing: the provider closes, which ends it", { timeout: 60_000 }, async () => {
  const { backend, worker, source, ready } = setup(CONTAINER, { times: { soonMs: 20 } });
  const closed = deferred<void>();
  let packing = false;
  const { create } = source;
  source.create = async (...args) => {
    const provider = (await create(...args)) as FakeProvider;
    const { close } = provider;
    provider.close = async () => {
      closed.resolve();
      await close.call(provider);
    };
    provider.sessionData = {
      list: async () => [{ sessionId: "s", state: "ready" }],
      apply: async () => {
        packing = true;
        await closed.promise;
      },
    };
    return provider;
  };
  backend.answer = { sessionData: [{ sessionId: "s", engine: "docker", action: "compact" }] };
  worker.start();
  await ready();
  await waitFor("packing", () => packing);
  const begun = Date.now();
  await worker.stop();
  assert.ok(Date.now() - begun < 4_000);
  assert.deepEqual(source.open, []);
});

test("what is on an engine that isn't used any more is reported and cleaned, until it is used again", { timeout: 60_000 }, async (t) => {
  const { backend, worker, source, ready } = setup(CONTAINER, { times: { reportMs: 60_000, soonMs: 20, leftMs: 50 } });
  t.after(() => worker.stop());
  const engine = (name: "docker" | "podman") => ({ name, version: "1", rootless: name === "podman" }) as ContainerEngine;
  const kept = { docker: new Set(["s1", "s2"]), podman: new Set(["s1"]) };
  const open: string[] = [];
  const asked: string[] = [];
  const storeOf = (name: "docker" | "podman") => ({
    list: async () => [...kept[name]].map((sessionId) => ({ sessionId, isolation: "container" as const, state: "ready" as const, bytes: 5 })),
    apply: async (actions: readonly { sessionId: string }[]) => void actions.forEach(({ sessionId }) => kept[name].delete(sessionId)),
  });
  source.leftOn = async (name, _config, free) => {
    asked.push(name);
    if (!free(engine(name))) return null;
    open.push(name);
    return { ...storeOf(name), engine: engine(name), close: async () => void open.splice(open.indexOf(name), 1) };
  };
  const { create } = source;
  source.create = async (...args) => {
    assert.ok(!open.includes("docker") || args[0].settings.runtime === "local", "closed before its provider is made");
    const provider = (await create(...args)) as FakeProvider;
    if (args[0].settings.runtime === "container") provider.sessionData = storeOf("docker");
    return provider;
  };
  const items = () => backend.heartbeats.findLast(({ sessionData }) => sessionData)?.sessionData?.items.map(({ sessionId, engine }) => `${engine}/${sessionId}`).sort().join();
  worker.start();
  await ready();
  await waitFor("both engines", () => items() === "docker/s1,docker/s2,podman-rootless/s1");
  assert.deepEqual(open, ["podman"]);

  backend.set({ runtime: "local" });
  await waitFor("the local runtime", () => open.length === 2);
  backend.answer = { sessionData: [{ sessionId: "s1", engine: "docker", isolation: "container", action: "delete" }] };
  await waitFor("the cleaning", () => items() === "docker/s2,podman-rootless/s1");
  assert.deepEqual([...kept.podman], ["s1"], "the other copy stays");

  backend.set({ runtime: "container" });
  await waitFor("containers", () => !open.includes("docker"));
  await worker.stop();
  assert.deepEqual(open, []);
});
