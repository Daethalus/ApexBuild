// The worker as the server uses it: `startWorker` with the real local provider
// and the real runner, running the scripted runtime, against a fake backend
// that speaks just enough of `/api/worker/*` and `/api/runner/*`.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import "../../../scripts/test-env.ts";

import type { ClaimedRun, ClaimRequest, Heartbeat, SandboxExit } from "@apex/protocol/dispatch";
import type { RunAssignment, RunnerEvent } from "@apex/protocol/runner";
import { API_HEADER, API_HEADER_VALUE } from "@apex/protocol/version";
import { defaultWorkerSettings } from "@apex/protocol/worker-settings";

import { startWorker, type RunningWorker, type StartWorkerOptions } from "../src/index.ts";

const TOKEN = "worker-token";
const RUNNER_ENTRY = fileURLToPath(import.meta.resolve("@apex/runner"));

async function waitFor<T>(label: string, fn: () => T | undefined | false, timeout = 30_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A port nothing listens on yet. */
async function freePort(): Promise<number> {
  const server = createTcpServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

class FakeBackend {
  readonly #server: Server;
  readonly queue: { run: ClaimedRun; script: unknown[] }[] = [];
  readonly #scripts = new Map<string, unknown[]>();
  readonly claims: ClaimRequest[] = [];
  readonly heartbeats: Heartbeat[] = [];
  readonly exits: { runId: string; exit: SandboxExit }[] = [];
  readonly events = new Map<string, RunnerEvent[]>();
  readonly cancelled = new Set<string>();
  /** What a server says about the worker; empty for one that doesn't yet. */
  answer: object = {
    installId: "install",
    workerId: "test-worker",
    settings: { revision: 1, value: { ...defaultWorkerSettings("local"), slots: 2 } },
  };

  constructor() {
    this.#server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
      const json = (value: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json", [API_HEADER]: API_HEADER_VALUE });
        res.end(JSON.stringify(value));
      };
      const url = req.url ?? "";
      const auth = req.headers.authorization;

      if (url.startsWith("/api/worker/")) {
        if (auth !== `Bearer ${TOKEN}`) return json({ error: "Unauthorized" }, 401);
        const route = url.slice("/api/worker/".length);
        if (route === "heartbeat") {
          this.heartbeats.push(JSON.parse(body));
          return json({ destroy: [], ...this.answer });
        }
        if (route === "claim") {
          this.claims.push(JSON.parse(body));
          const next = this.queue.shift();
          if (next) {
            this.#scripts.set(next.run.runId, next.script);
            return json({ runs: [next.run] });
          }
          // A short long poll.
          setTimeout(() => json({ runs: [] }), 50);
          return;
        }
        const exited = /^sandboxes\/([^/]+)\/exited$/.exec(route);
        if (exited) {
          this.exits.push({ runId: exited[1], exit: JSON.parse(body) });
          return json({});
        }
        return json({ error: "Not found" }, 404);
      }

      const [, runId = "", route = ""] = /^\/api\/runner\/runs\/([^/?]+)\/?([^?]*)/.exec(url) ?? [];
      if (auth !== `Bearer token-${runId}`) return json({ error: "Not found" }, 404);
      if (!route) return json({ assignment: this.#assignment(runId) });
      if (route === "events") {
        const events = (JSON.parse(body) as { events: RunnerEvent[] }).events;
        this.events.set(runId, [...(this.events.get(runId) ?? []), ...events]);
        return json({ status: "ok", lastSeq: events.at(-1)?.seq ?? 0, cancelRequested: this.cancelled.has(runId) });
      }
      if (route === "commands") {
        res.writeHead(200, { "content-type": "text/event-stream", [API_HEADER]: API_HEADER_VALUE });
        res.flushHeaders();
        return;
      }
      json({});
    });
  }

  #assignment(runId: string): RunAssignment {
    return {
      runId,
      sessionId: `session-${runId}`,
      prompt: JSON.stringify(this.#scripts.get(runId)),
      history: [],
      agent: {
        id: "agent",
        name: "Scripted",
        instructions: "",
        runtimes: [{ id: "scripted", name: "Scripted", model: { id: "scripted", name: "Scripted" } }],
      },
      role: "manager",
      environment: "",
      tools: [],
      isolation: "none",
      git: null,
    };
  }

  add(runId: string, script: unknown[]) {
    this.queue.push({ run: { runId, attempt: 1, token: `token-${runId}`, timeoutMs: 60_000 }, script });
  }

  async listen(port: number) {
    this.#server.listen(port, "127.0.0.1");
    await new Promise((resolve) => this.#server.once("listening", resolve));
  }

  async close() {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}

/** A worker and a backend that isn't listening yet. */
async function setup(t: TestContext, options: Partial<StartWorkerOptions> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "apex-worker-"));
  const backend = new FakeBackend();
  const port = await freePort();
  const logs: string[] = [];
  const worker: RunningWorker = await startWorker({
    backendUrl: `http://127.0.0.1:${port}`,
    token: TOKEN,
    sandboxRoot: path.join(root, "sandboxes"),
    apexImage: null,
    release: null,
    runnerEntry: RUNNER_ENTRY,
    log: (...args) => logs.push(args.map(String).join(" ")),
    env: { ...process.env, APEX_ENABLE_SCRIPTED_RUNTIME: "1" },
    ...options,
  });
  t.after(async () => {
    await worker.stop();
    await backend.close();
    await rm(root, { recursive: true, force: true });
  });
  return { backend, port, worker, logs, sandboxes: path.join(root, "sandboxes", "test-worker") };
}

test("a worker started before the server runs what the server queues", { timeout: 60_000 }, async (t) => {
  const { backend, port, worker, logs, sandboxes } = await setup(t);
  await waitFor("a failed heartbeat", () => logs.some((line) => line.startsWith("Heartbeat failed")));
  backend.add("run-1", [{ reply: "Hello from the runner." }]);
  await backend.listen(port);

  await waitFor("the end of the run", () => backend.exits.length > 0);
  const events = backend.events.get("run-1") ?? [];
  assert.equal(
    events.map((event) => (event.type === "text-delta" ? event.delta : "")).join(""),
    "Hello from the runner.",
    logs.join("\n")
  );
  assert.equal(events.find((event) => event.type === "run-finished")?.status, "completed");
  const finished = events.find((event) => event.type === "run-finished");
  assert.deepEqual(finished?.type === "run-finished" && finished.workspace, { clean: true });
  const [{ runId, exit }] = backend.exits;
  assert.equal(runId, "run-1");
  assert.equal(exit.stage, "run");
  assert.equal(exit.exitCode, 0);
  assert.equal(backend.claims[0].slots, 2);
  assert.equal(backend.claims[0].isolation, "none");
  assert.ok(!("workerId" in backend.heartbeats[0]), "the token names the worker");

  await worker.stop();
  assert.deepEqual(await readdir(sandboxes).catch(() => []), [], "the run's directory is removed");
});

test("a failed and a cancelled run say what their working directory holds too", { timeout: 60_000 }, async (t) => {
  const { backend, port } = await setup(t);
  await backend.listen(port);
  backend.add("run-failed", [{ reply: "Trying." }, { error: "It broke." }]);
  backend.add("run-cancelled", [{ reply: "Working." }, { sleep: 60_000 }]);
  backend.cancelled.add("run-cancelled");
  await waitFor("both ends", () => backend.exits.length === 2);
  for (const status of ["failed", "cancelled"]) {
    const finished = backend.events.get(`run-${status}`)?.find((event) => event.type === "run-finished");
    assert.ok(finished?.type === "run-finished");
    assert.deepEqual([finished.status, finished.workspace], [status, { clean: true }]);
  }
});

test("stop ends the run in progress, reports it and resolves", { timeout: 60_000 }, async (t) => {
  const { backend, port, worker, sandboxes } = await setup(t);
  await backend.listen(port);
  backend.add("run-2", [{ reply: "Working." }, { sleep: 60_000 }]);
  await waitFor("the reply", () =>
    backend.events.get("run-2")?.some((event) => event.type === "text-delta")
  );
  assert.ok(existsSync(path.join(sandboxes, "run-2.1")));

  const started = Date.now();
  await worker.stop();
  assert.ok(Date.now() - started < 10_000);
  assert.equal(backend.exits.length, 1);
  assert.equal(backend.exits[0].exit.stage, "run");
  assert.equal(backend.exits[0].exit.reason, "The worker shut down.");
  assert.equal(existsSync(path.join(sandboxes, "run-2.1")), false);

  const { claims, heartbeats } = backend;
  const before = [claims.length, heartbeats.length];
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([claims.length, heartbeats.length], before, "nothing runs after the stop");
});

test("stop resolves when no server ever answered", { timeout: 10_000 }, async (t) => {
  const { worker } = await setup(t);
  await worker.stop();
});

test("a refused worker stops and says why", { timeout: 10_000 }, async (t) => {
  const fatal: Error[] = [];
  const { backend, port } = await setup(t, { token: "wrong", onFatal: (err) => fatal.push(err) });
  await backend.listen(port);
  await waitFor("the refusal", () => fatal.length > 0);
  assert.equal(fatal[0].message, "Unauthorized");
  assert.equal(backend.claims.length, 0);
});

test("a server that sends no settings yet gets a local worker with four slots", { timeout: 60_000 }, async (t) => {
  const { backend, port } = await setup(t);
  backend.answer = {};
  await backend.listen(port);
  backend.add("run-3", [{ reply: "Hi." }]);
  await waitFor("the end of the run", () => backend.exits.length > 0);
  assert.deepEqual([backend.claims[0].slots, backend.claims[0].provider], [4, "local"]);
});

test("options that can't work are refused at the start", async () => {
  const options: StartWorkerOptions = {
    backendUrl: "http://127.0.0.1:9",
    token: TOKEN,
    apexImage: null,
    release: null,
    sandboxRoot: path.join(tmpdir(), "apex-worker-unused"),
    runnerEntry: RUNNER_ENTRY,
    log: () => {},
  };
  await assert.rejects(startWorker({ ...options, runnerEntry: "/nonexistent/runner.js" }), {
    message: `No runner found at ${path.resolve("/nonexistent/runner.js")}.`,
  });
});
