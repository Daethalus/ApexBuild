import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import type {
  ClaimedRun,
  ClaimRequest,
  Heartbeat,
  HeartbeatResponse,
  SandboxExit,
} from "@apex/protocol/dispatch";
import type {
  Sandbox,
  SandboxExitInfo,
  SandboxProvider,
  SandboxSpec,
} from "@apex/provider";

import {
  Backend,
  WorkerForbiddenError,
  WorkerProtocolError,
  WorkerTakenOverError,
  type WorkerBackend,
} from "../src/backend.ts";
import { SandboxWorker, type WorkerOptions } from "../src/worker.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor<T>(label: string, fn: () => T | Promise<T>, timeout = 5_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

class FakeSandbox implements Sandbox {
  readonly id: string;
  readonly runId: string;
  readonly attempt: number;
  readonly exit = deferred<SandboxExitInfo>();
  readonly exited = this.exit.promise;
  destroyed = 0;
  /** When set, `destroy` waits for it, like a kill that takes a while. */
  destroyGate: Promise<void> | null = null;

  constructor(runId: string, attempt: number) {
    this.id = `pid-${runId}-${attempt}`;
    this.runId = runId;
    this.attempt = attempt;
  }

  async destroy() {
    this.destroyed++;
    if (this.destroyGate) await this.destroyGate;
    this.exit.resolve({ ok: true });
  }
}

class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly isolation = "none" as const;
  readonly specs: SandboxSpec[] = [];
  readonly sandboxes: FakeSandbox[] = [];
  gate: { promise: Promise<void>; resolve: () => void } | null = null;
  failWith: Error | null = null;

  async create(spec: SandboxSpec, _signal: AbortSignal): Promise<Sandbox> {
    this.specs.push(spec);
    if (this.failWith) throw this.failWith;
    const sandbox = new FakeSandbox(spec.runId, spec.attempt);
    this.sandboxes.push(sandbox);
    if (this.gate) {
      const gate = this.gate;
      this.gate = null;
      await gate.promise;
    }
    return sandbox;
  }

  holdNext() {
    const gate = deferred<void>();
    this.gate = gate;
    return gate;
  }
}

class StubBackend implements WorkerBackend {
  readonly batches: ClaimedRun[][] = [];
  claimCalls = 0;
  readonly heartbeats: Heartbeat[] = [];
  readonly exits: { runId: string; exit: SandboxExit }[] = [];
  destroyNext: HeartbeatResponse["destroy"] = [];
  /** How many heartbeats fail before one is answered. */
  heartbeatFailures = 0;
  readonly #waiting = new Set<() => void>();

  /** Queue a batch for a claim that is waiting now, or the next one. */
  push(batch: ClaimedRun[]) {
    this.batches.push(batch);
    for (const wake of [...this.#waiting]) wake();
  }

  readonly claims: ClaimRequest[] = [];
  /** When set, every claim throws it. */
  claimError: Error | null = null;

  async claim(request: ClaimRequest, signal: AbortSignal) {
    this.claimCalls++;
    this.claims.push(request);
    if (this.claimError) throw this.claimError;
    for (;;) {
      const batch = this.batches.shift();
      if (batch) return batch;
      if (signal.aborted) return [];
      await new Promise<void>((resolve) => {
        const done = () => {
          this.#waiting.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        this.#waiting.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  async heartbeat(report: Heartbeat) {
    if (this.heartbeatFailures > 0) {
      this.heartbeatFailures--;
      throw new Error("connect ECONNREFUSED");
    }
    this.heartbeats.push(report);
    return { destroy: this.destroyNext };
  }

  /** Called after each exit report. */
  onExit: (() => void) | null = null;

  async sandboxExited(runId: string, exit: SandboxExit) {
    this.exits.push({ runId, exit });
    this.onExit?.();
  }
}

function claimed(runId = `run-${randomUUID()}`): ClaimedRun {
  return {
    runId,
    attempt: 1,
    token: `token-${randomUUID()}`,
    timeoutMs: 60_000,
  };
}

function makeWorker(
  backend: StubBackend,
  provider: FakeProvider,
  slots = 4,
  extra: Partial<WorkerOptions> = {}
): { worker: SandboxWorker } {
  const worker = new SandboxWorker({
    owner: "test",
    instanceId: randomUUID(),
    slots,
    backendUrl: "http://backend.test",
    backend,
    provider,
    heartbeatMs: 60_000,
    log: () => {},
    ...extra,
  });
  return { worker };
}

test("a claimed run is reported as creating before create resolves", async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  const run = claimed();
  backend.batches.push([run]);
  const gate = provider.holdNext();
  const { worker } = makeWorker(backend, provider);

  worker.start();
  await waitFor("the create call", () => provider.specs.length === 1);
  await worker.heartbeat();
  const report = backend.heartbeats.at(-1);
  assert.deepEqual(report?.sandboxes, [
    { runId: run.runId, attempt: run.attempt, state: "creating" },
  ]);
  assert.equal(provider.specs[0].runToken, run.token);
  assert.equal(provider.specs[0].env.APEX_RUN_ID, run.runId);
  assert.equal(provider.specs[0].env.APEX_BACKEND_URL, "http://backend.test");

  gate.resolve();
  await waitFor("the sandbox to start", () => provider.sandboxes[0] && worker.tracked[0]?.state === "running");
  await worker.heartbeat();
  assert.equal(backend.heartbeats.at(-1)?.sandboxes[0]?.state, "running");
  await worker.stop();
});

test("entries in destroy are destroyed and untracked", async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  const run = claimed();
  backend.batches.push([run]);
  const { worker } = makeWorker(backend, provider);

  worker.start();
  await waitFor("the sandbox", () => provider.sandboxes.length === 1);
  await worker.heartbeat();
  const sandbox = provider.sandboxes[0];
  backend.destroyNext = [{ runId: run.runId, attempt: run.attempt }];
  await worker.heartbeat();
  assert.equal(sandbox.destroyed, 1);
  assert.equal(worker.tracked.length, 0);

  backend.destroyNext = [];
  await worker.heartbeat();
  assert.deepEqual(backend.heartbeats.at(-1)?.sandboxes, []);
  assert.equal(backend.exits.length, 0, "a destroyed sandbox does not report an exit");
  await worker.stop();
});

test("a failed create is posted as stage create", async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  provider.failWith = new Error("no image");
  const run = claimed();
  backend.batches.push([run]);
  const { worker } = makeWorker(backend, provider);

  worker.start();
  const exit = await waitFor("the create failure", () => backend.exits[0]);
  assert.equal(exit.runId, run.runId);
  assert.equal(exit.exit.stage, "create");
  assert.equal(exit.exit.reason, "no image");
  assert.equal(worker.tracked.length, 0);
  await worker.stop();
});

test("slots are respected", async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  const first = claimed();
  const second = claimed();
  backend.batches.push([first], [second]);
  const gate = provider.holdNext();
  const { worker } = makeWorker(backend, provider, 1);

  worker.start();
  await waitFor("the first create", () => provider.specs.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(backend.claimCalls, 1, "the full worker does not claim a second run");
  gate.resolve();
  await worker.stop();
});

test("a run claimed again destroys the old attempt's sandbox", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  const first = claimed();
  backend.batches.push([first]);
  const { worker } = makeWorker(backend, provider);

  worker.start();
  await waitFor("the first sandbox", () => worker.tracked[0]?.state === "running");
  const old = provider.sandboxes[0];
  backend.push([{ ...first, attempt: 2, token: `token-${randomUUID()}` }]);
  await waitFor(
    "the second sandbox",
    () => provider.sandboxes.length === 2 && worker.tracked[0]?.state === "running"
  );
  assert.equal(old.destroyed, 1);
  await worker.heartbeat();
  assert.deepEqual(
    backend.heartbeats.at(-1)?.sandboxes.map((sandbox) => sandbox.attempt),
    [2]
  );
  assert.equal(backend.exits.length, 0, "the stale attempt's exit is not reported");
  await worker.stop();
});

test("a slow destroy doesn't hold up the heartbeat and keeps its slot", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  const run = claimed();
  backend.batches.push([run]);
  const { worker } = makeWorker(backend, provider, 1);

  worker.start();
  await waitFor("the sandbox", () => worker.tracked[0]?.state === "running");
  const sandbox = provider.sandboxes[0];
  const slow = deferred<void>();
  sandbox.destroyGate = slow.promise;
  backend.destroyNext = [{ runId: run.runId, attempt: run.attempt }];
  await worker.heartbeat();
  assert.equal(sandbox.destroyed, 1);
  assert.equal(worker.tracked.length, 0);

  backend.destroyNext = [];
  const claims = backend.claimCalls;
  backend.push([claimed()]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(backend.claimCalls, claims, "the slot is in use until the destroy finishes");
  slow.resolve();
  await waitFor("the next claim", () => backend.claimCalls > claims);
  await worker.stop();
});

test("on shutdown, a sandbox still being created is requeued and a running one closed", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  const running = claimed();
  const creating = claimed();
  backend.batches.push([running]);
  const { worker } = makeWorker(backend, provider);

  worker.start();
  await waitFor("the running sandbox", () => worker.tracked[0]?.state === "running");
  const gate = provider.holdNext();
  backend.push([creating]);
  await waitFor("the second create", () => provider.specs.length === 2);

  // Let the creation finish only once shutdown is reporting, so it is still
  // in progress when the worker decides how to report it.
  backend.onExit = () => gate.resolve();
  await worker.stop();
  const stages = Object.fromEntries(backend.exits.map((e) => [e.runId, e.exit.stage]));
  assert.deepEqual(stages, { [running.runId]: "run", [creating.runId]: "create" });
  assert.equal(provider.sandboxes[0].destroyed, 1);
  assert.equal(provider.sandboxes[1].destroyed, 1, "a sandbox created after the stop is destroyed");
});

test("claims and heartbeats report the provider and its isolation", async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  const { worker } = makeWorker(backend, provider);

  worker.start();
  await waitFor("the first claim", () => backend.claims.length > 0);
  await worker.heartbeat();
  assert.equal(backend.claims[0].provider, "fake");
  assert.equal(backend.claims[0].isolation, "none");
  assert.equal(backend.heartbeats.at(-1)?.isolation, "none");
  assert.equal(backend.heartbeats.at(-1)?.provider, "fake");
  await worker.stop();
});

test("a 403 from the backend is fatal", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  backend.claimError = new WorkerForbiddenError("This backend doesn't accept unsandboxed workers.");
  const provider = new FakeProvider();
  const fatal: Error[] = [];
  const worker = new SandboxWorker({
    owner: "test",
    instanceId: randomUUID(),
    slots: 1,
    backendUrl: "http://backend.test",
    backend,
    provider,
    heartbeatMs: 60_000,
    log: () => {},
    onFatal: (err) => fatal.push(err),
  });

  worker.start();
  await waitFor("the fatal error", () => fatal.length === 1);
  assert.match(fatal[0].message, /doesn't accept unsandboxed workers/);
  await worker.stop();
});

// --- A proxy in front of the backend ---

/** Answer worker requests with `handler` and record them; restores `fetch` after. */
function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; headers: Headers }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), headers: new Headers(init.headers) });
    return handler(String(input), init);
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** The backend's own answer, marked `X-Apex-Api: 1`. */
function apexJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-apex-api": "1" },
  });
}

function httpWorker(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  provider: FakeProvider,
  fatal: Error[] = []
) {
  const http = stubFetch(handler);
  const worker = new SandboxWorker({
    owner: "test",
    instanceId: randomUUID(),
    slots: 1,
    backendUrl: "http://backend.test",
    backend: new Backend("http://backend.test", "token"),
    provider,
    heartbeatMs: 60_000,
    log: () => {},
    onFatal: (err) => fatal.push(err),
  });
  return { http, worker };
}

test("an unmarked 409 is not fatal: the claim retries", { timeout: 10_000 }, async () => {
  const provider = new FakeProvider();
  const fatal: Error[] = [];
  const claims: string[] = [];
  const { http, worker } = httpWorker(
    (url, init) => {
      if (url.endsWith("/heartbeat")) return apexJson({ destroy: [] });
      claims.push(url);
      // The first answer is a proxy's (no `X-Apex-Api`); then the real backend
      // long-polls, which lasts until the request is aborted.
      if (claims.length === 1) return new Response("Conflict", { status: 409 });
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    },
    provider,
    fatal
  );

  try {
    worker.start();
    await waitFor("the claim to be retried", () => claims.length >= 2, 5_000);
    assert.deepEqual(fatal, [], "a proxy's 409 doesn't stop the worker");
  } finally {
    await worker.stop();
    http.restore();
  }
});

test("a marked 409 is fatal", { timeout: 5_000 }, async () => {
  const provider = new FakeProvider();
  const fatal: Error[] = [];
  const { http, worker } = httpWorker(
    () => apexJson({ error: "This worker id is in use by another instance." }, 409),
    provider,
    fatal
  );

  try {
    worker.start();
    await waitFor("the fatal error", () => fatal.length === 1);
    assert.ok(fatal[0] instanceof WorkerTakenOverError);
    assert.match(fatal[0].message, /in use by another instance/);
  } finally {
    await worker.stop();
    http.restore();
  }
});

test("a marked 426 is fatal: this worker is too old", { timeout: 5_000 }, async () => {
  const provider = new FakeProvider();
  const fatal: Error[] = [];
  const { http, worker } = httpWorker(
    () =>
      apexJson(
        { error: "This client speaks protocol version 1; this backend accepts 2 and 3." },
        426
      ),
    provider,
    fatal
  );

  try {
    worker.start();
    await waitFor("the fatal error", () => fatal.length === 1);
    assert.ok(fatal[0] instanceof WorkerProtocolError);
    assert.match(fatal[0].message, /^This worker is too old for the backend\./);
  } finally {
    await worker.stop();
    http.restore();
  }
});

test("nothing is claimed before the backend answers a heartbeat", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  backend.heartbeatFailures = 2;
  const { worker } = makeWorker(backend, new FakeProvider());

  worker.start();
  await waitFor("a failed heartbeat", () => backend.heartbeatFailures < 2);
  assert.equal(backend.claimCalls, 0);
  await waitFor("the first claim", () => backend.claimCalls === 1);
  assert.equal(backend.heartbeats.length, 1);
  await worker.stop();
});

test("a fatal answer ends the runs in progress", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  backend.batches.push([claimed()]);
  const fatal: Error[] = [];
  const { worker } = makeWorker(backend, provider, 4, { onFatal: (err) => fatal.push(err) });

  worker.start();
  await waitFor("the sandbox", () => worker.tracked[0]?.state === "running");
  backend.heartbeat = async () => {
    throw new WorkerTakenOverError("taken over");
  };
  await worker.heartbeat();
  assert.equal(fatal.length, 1);
  await worker.stop();
  assert.equal(provider.sandboxes[0].destroyed, 1);
  assert.equal(worker.tracked.length, 0);
});

test("a drain takes no new runs and waits for the current ones", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  backend.batches.push([claimed(), claimed()]);
  const { worker } = makeWorker(backend, provider);
  worker.start();
  await waitFor("both sandboxes", () => worker.tracked.filter((t) => t.state === "running").length === 2);

  let drained = false;
  const drain = worker.drain(60_000).then(() => (drained = true));
  // The claim that was waiting is over by then.
  await new Promise((resolve) => setTimeout(resolve, 20));
  backend.push([claimed()]);
  provider.sandboxes[0].exit.resolve({ ok: true });
  await waitFor("the first run's end", () => worker.tracked.length === 1);
  await worker.heartbeat();
  assert.equal(backend.heartbeats.at(-1)?.slots, 1, "no slot is reported as free");
  assert.equal(drained, false);
  provider.sandboxes[1].exit.resolve({ ok: true });
  await drain;
  assert.equal(provider.sandboxes.length, 2, "nothing was claimed during the drain");
  assert.deepEqual(backend.exits.map(({ exit }) => exit.reason), [undefined, undefined]);
});

test("a drain ends what is left after its time, and an idle one ends at once", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  backend.batches.push([claimed()]);
  const { worker } = makeWorker(backend, provider);
  worker.start();
  await waitFor("the sandbox", () => worker.tracked[0]?.state === "running");
  await worker.drain(100);
  assert.equal(provider.sandboxes[0].destroyed, 1);
  assert.equal(backend.exits[0].exit.reason, "The worker shut down.");

  const idle = makeWorker(new StubBackend(), new FakeProvider()).worker;
  idle.start();
  await idle.drain(60_000);
});

test("a takeover during a drain leaves the runs alone", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  backend.batches.push([claimed()]);
  const fatal: Error[] = [];
  const { worker } = makeWorker(backend, provider, 4, { onFatal: (err) => fatal.push(err) });
  worker.start();
  await waitFor("the sandbox", () => worker.tracked[0]?.state === "running");
  const drain = worker.drain(60_000);
  backend.heartbeat = async () => {
    throw new WorkerTakenOverError("taken over");
  };
  await worker.heartbeat();
  assert.deepEqual([fatal.length, provider.sandboxes[0].destroyed], [0, 0]);
  provider.sandboxes[0].exit.resolve({ ok: true });
  await drain;
  assert.equal(backend.exits.length, 1);
});

test("a run that ends while the worker stops is reported once", { timeout: 5_000 }, async () => {
  const backend = new StubBackend();
  const provider = new FakeProvider();
  backend.batches.push([claimed()]);
  const { worker } = makeWorker(backend, provider);

  worker.start();
  await waitFor("the sandbox", () => worker.tracked[0]?.state === "running");
  provider.sandboxes[0].exit.resolve({ ok: true });
  await worker.stop();
  assert.equal(backend.exits.length, 1);
  assert.equal(worker.tracked.length, 0);
});
