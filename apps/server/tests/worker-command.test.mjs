// `apexbuild worker` as a process of its own, with real runners, against a
// server process that is killed, stopped and started again. Set
// APEX_TEST_ENTRY to run it on the bundle: `dist/index.js`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const entry = path.resolve(process.env.APEX_TEST_ENTRY ?? path.join(import.meta.dirname, "../src/index.ts"));
const root = mkdtempSync(path.join(tmpdir(), "apexbuild-workers-"));
const data = path.join(root, "data");
const children = new Set();

after(() => {
  // The runners are process groups of their own; the server's end is theirs.
  for (const child of children) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function start(args, env) {
  const cwd = mkdtempSync(path.join(root, "cwd-"));
  const child = spawn(process.execPath, [entry, ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, APEX_ENABLE_SCRIPTED_RUNTIME: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => {
      children.delete(child);
      resolve(code ?? signal);
    })
  );
  return { child, cwd, exited, output: () => output };
}

async function waitFor(label, fn, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(50);
  }
}

const port = await new Promise((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const url = `http://127.0.0.1:${port}`;
let server;
let cookie = "";

async function startServer(env = {}) {
  server = start([], {
    APEX_DATA_DIR: data,
    APEX_PORT: String(port),
    APEX_HOST: "127.0.0.1",
    // No runner, so no worker of its own takes the runs.
    APEX_RUNNER_ENTRY: path.join(root, "no-runner.js"),
    APEX_WORKER_LEASE_MS: "8000",
    APEX_RUN_LEASE_MS: "8000",
    APEX_QUEUE_CHECK_MS: "500",
    ...env,
  });
  await waitFor("the server", () => {
    if (server.child.exitCode !== null) throw new Error(server.output());
    return server.output().includes("APEX_READY");
  });
}

const startWorker = (token, env = {}) =>
  start(["worker"], { APEX_SERVER_URL: url, APEX_WORKER_TOKEN: token, ...env });
const connected = (worker) => waitFor("the worker to connect", () => worker.output().includes("Connected."));

async function api(path, { method = "GET", body, status = 200 } = {}) {
  const response = await fetch(`${url}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text.slice(0, 300)}`);
  if (path === "/auth/register") cookie = response.headers.getSetCookie()[0].split(";")[0];
  return text ? JSON.parse(text) : undefined;
}

/** Runs agents as processes: test machines have no Docker, which is what a new worker starts with. */
async function addWorker(name) {
  const { token } = await api("/workers", { method: "POST", body: { name }, status: 201 });
  await api(`/workers/${name}/settings`, { method: "PATCH", body: { runtime: "local" } });
  return token;
}
const removeWorker = (name) => api(`/workers/${name}`, { method: "DELETE" });
const workerInfo = async (name) => (await api("/workers")).workers.find((worker) => worker.id === name);

/** Signal the runners of a worker: each is a process group of its own. */
async function signalRunners(worker, signal) {
  const { stdout } = spawn("ps", ["-o", "pid=", "--ppid", String(worker.child.pid)]);
  let pids = "";
  for await (const chunk of stdout) pids += chunk;
  for (const pid of pids.trim().split(/\s+/)) process.kill(-Number(pid), signal);
}

let base;
async function send(steps) {
  const { session } = await api("/sessions", { method: "POST", body: { workspace: "w", title: "S" }, status: 201 });
  await api(`/sessions/${session.id}/runs`, {
    method: "POST",
    body: { message: JSON.stringify(steps) },
    status: 202,
  });
  return session.id;
}

/** The session's reply so far, and its run when it is still going. */
async function reply(id) {
  const { session } = await api(`/sessions/${id}`);
  const answers = session.messages.filter((message) => message.role === "assistant");
  return { text: answers.map((message) => message.versions.at(-1)).join("|"), run: session.activeRun ?? session.lastRun, session };
}

/** `count` short paragraphs, one every `ms`. */
const words = (count) => Array.from({ length: count }, (_, i) => `part-${i}.`);
const slowly = (count, ms) => words(count).flatMap((word) => [{ reply: word }, { sleep: ms }]);
const saying = (id, text) => waitFor(`"${text}"`, async () => (await reply(id)).text.includes(text));
const finished = async (id) =>
  waitFor(
    "the run's end",
    async () => {
      const state = await reply(id);
      return !["queued", "running"].includes(state.run?.status) && state;
    },
    60_000
  );

before(async () => {
  await startServer();
  await api("/auth/register", {
    method: "POST",
    body: { email: "ada@example.com", password: "test-password-123", name: "Ada" },
    status: 201,
  });
  const { workspace } = await api("/workspaces", { method: "POST", body: { name: "W" }, status: 201 });
  base = `/workspaces/${workspace.slug}`;
  await api(`${base}/agents`, {
    method: "POST",
    body: { name: "S", role: "manager", instructions: "x", runtimes: [{ runtime: "scripted", model: "scripted" }] },
    status: 201,
  });
});

test("settings that can't work and refused tokens end the worker with a clear message", async () => {
  for (const [env, message] of [
    [{}, /Set APEX_SERVER_URL/],
    [{ APEX_SERVER_URL: "apex.example.com" }, /APEX_SERVER_URL must be an http/],
    [{ APEX_SERVER_URL: url }, /Set APEX_WORKER_TOKEN/],
    [{ APEX_SERVER_URL: url, APEX_WORKER_TOKEN: "x", APEX_IMAGE: "--privileged" }, /APEX_IMAGE must be an image name/],
    [{ APEX_SERVER_URL: url, APEX_WORKER_TOKEN: "wrong" }, /refused APEX_WORKER_TOKEN: The worker token isn't valid/],
  ]) {
    const worker = start(["worker"], env);
    assert.equal(await worker.exited, 1);
    assert.match(worker.output(), message);
  }
  const unknown = start(["wroker"], {});
  assert.equal(await unknown.exited, 1);
  assert.match(unknown.output(), /Unknown command "wroker"/);
});

test("a server without a runner serves, and says that it runs no agents", async () => {
  assert.match(server.output(), /No runner found at .*no-runner\.js, so this server runs no agents itself/);
});

test("a second server on the data directory is refused, and a crash leaves no lock behind", async () => {
  const second = start([], { APEX_DATA_DIR: data, APEX_PORT: "0" });
  assert.equal(await second.exited, 1);
  assert.match(second.output(), /Another ApexBuild server is already using .*data/);

  server.child.kill("SIGKILL");
  await server.exited;
  assert.ok(existsSync(path.join(data, "apex.lock")), "the file is still there");
  await startServer();
});

test("a run survives a crash and a restart of the server, with no text lost or repeated", async () => {
  const worker = startWorker(await addWorker("survivor"));
  await connected(worker);
  assert.deepEqual(readdirSync(worker.cwd), [], "it creates no data directory");

  const id = await send(slowly(120, 150));
  await saying(id, "part-5.");
  server.child.kill("SIGKILL");
  await server.exited;
  // Longer than a run's and a worker's lease (8 s), and the runner comes back
  // only after the server has looked for expired leases (every second): what
  // saves the run is the time the server gives back.
  await signalRunners(worker, "SIGSTOP");
  await sleep(10_000);
  await startServer();
  await sleep(3_000);
  await signalRunners(worker, "SIGCONT");
  await saying(id, "part-70.");
  // Now a clean stop, which must not settle the run either.
  server.child.kill("SIGTERM");
  assert.equal(await server.exited, 0, server.output());
  await startServer();

  const { text, run } = await finished(id);
  assert.equal(run.status, "completed", worker.output());
  assert.equal(text, words(120).join("\n\n"));

  // The same worker process goes on with the next run.
  const next = await send([{ reply: "Still here." }]);
  assert.equal((await finished(next)).text, "Still here.");
  await removeWorker("survivor");
  assert.equal(await worker.exited, 1);
  assert.match(worker.output(), /refused APEX_WORKER_TOKEN/);
});

test("a worker waits for a server that isn't up yet", async () => {
  const token = await addWorker("early");
  server.child.kill("SIGTERM");
  await server.exited;
  const worker = startWorker(token);
  await waitFor("a failed heartbeat", () => worker.output().includes("Heartbeat failed, trying again"));
  await startServer();
  await connected(worker);
  worker.child.kill("SIGTERM");
  assert.equal(await worker.exited, 0);
  await removeWorker("early");
});

test("SIGTERM drains: the current run ends well, no new one starts", async () => {
  const worker = startWorker(await addWorker("drained"));
  await connected(worker);
  // Long enough that the signal comes before its end, also on a busy machine.
  const id = await send(slowly(100, 100));
  await saying(id, "part-2.");
  worker.child.kill("SIGTERM");
  await waitFor("the drain", () => worker.output().includes("Waiting up to 25 s for 1 run(s) to end."));
  const later = await send([{ reply: "Not on this one." }]);
  assert.equal(await worker.exited, 0);
  assert.equal((await finished(id)).text, words(100).join("\n\n"));
  assert.equal((await reply(later)).run.status, "queued");
  await removeWorker("drained");

  // A second signal doesn't wait: what isn't done is ended, and says so.
  const short = startWorker(await addWorker("short"));
  assert.equal((await finished(later)).text, "Not on this one.");
  const cut = await send([{ reply: "Working." }, { sleep: 60_000 }]);
  await saying(cut, "Working.");
  short.child.kill("SIGTERM");
  await waitFor("the drain", () => short.output().includes("Waiting up to 25 s"));
  short.child.kill("SIGTERM");
  assert.equal(await short.exited, 0);
  const ended = await finished(cut);
  assert.equal(ended.run.status, "failed");
  assert.match(ended.run.error, /The worker shut down/);
  await removeWorker("short");
});

test("a second process with the token takes over, and the first stops", async () => {
  const token = await addWorker("shared");
  const first = startWorker(token);
  await connected(first);
  const id = await send([{ reply: "On the first." }, { sleep: 60_000 }]);
  await saying(id, "On the first.");
  const second = startWorker(token);
  await connected(second);
  assert.equal(await first.exited, 0, "0, so a restart policy doesn't take it back");
  assert.match(first.output(), /Another process with the same worker token took over/);
  const ended = await finished(id);
  assert.equal(ended.run.status, "failed");
  assert.equal((await finished(await send([{ reply: "On the second." }]))).text, "On the second.");
  assert.equal((await workerInfo("shared")).online, true);
  second.child.kill("SIGTERM");
  assert.equal(await second.exited, 0);
  await removeWorker("shared");
});

test("a worker that goes silent: its started runs fail, the others go to another worker", async () => {
  const silent = startWorker(await addWorker("silent"));
  await connected(silent);
  const id = await send([{ reply: "Before the silence." }, { sleep: 120_000 }]);
  await saying(id, "Before the silence.");
  // The machine is gone: the worker, and the runner in its own process group.
  silent.child.kill("SIGSTOP");
  await signalRunners(silent, "SIGKILL");
  // Its waiting claim is still open, so this run may be handed to it: then it
  // never starts there and goes back in the queue.
  const queued = await send([{ reply: "Elsewhere." }]);
  await sleep(1_000);
  const other = startWorker(await addWorker("other"));

  const lost = await finished(id);
  assert.equal(lost.run.status, "failed");
  assert.match(lost.run.error, /stopped responding/);
  assert.equal((await finished(queued)).text, "Elsewhere.");
  assert.equal((await workerInfo("silent")).online, false);
  assert.equal((await workerInfo("other")).online, true);
  silent.child.kill("SIGKILL");
  other.child.kill("SIGTERM");
  await other.exited;
});

test("the environment can't take the guard off agents: APEX_LOCAL_SANDBOXED is gone", async () => {
  const worker = startWorker(await addWorker("unguarded"), { APEX_LOCAL_SANDBOXED: "true" });
  await connected(worker);
  await finished(await send([{ reply: "Hi." }]));
  server.child.kill("SIGTERM");
  await server.exited;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(data, "apex.db"), { readOnly: true });
  const rows = db.prepare("select distinct worker_id, isolation from runs where worker_id = 'unguarded'").all();
  db.close();
  assert.deepEqual(rows.map((row) => row.isolation), ["none"]);
  worker.child.kill("SIGTERM");
  assert.equal(await worker.exited, 0);
});

test("local mode shows its built-in worker, and none can be added or removed", async () => {
  await startServer({ APEX_MODE: "local", APEX_LAUNCH_TOKEN: "launch" });
  const signedIn = await fetch(`${url}/api/auth/local?token=launch`, { redirect: "manual" });
  cookie = signedIn.headers.getSetCookie()[0].split(";")[0];
  assert.ok(await workerInfo("local"));
  await api("/workers", { method: "POST", body: { name: "x" }, status: 404 });
  await api("/workers/other", { method: "DELETE", status: 404 });
  server.child.kill("SIGTERM");
  await server.exited;
});
